// 增量同步与本地快照的回归测试：全量一次 → 之后只拉变更；删除历史生效；
// 本地状态损坏可自愈；服务端限流/登录失效有明确提示且不反复打接口。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMock, ms } from "./mock-server.mjs";

const stateDir = mkdtempSync(path.join(tmpdir(), "yimu-sync-"));
const USER_ID = "1469378";

let mock;
let call;
let client;
let snapshotPath;
let month;

test.before(async () => {
  mock = await createMock();
  Object.assign(process.env, {
    YIMU_MOCK_BASE: mock.base,
    YIMU_TOKEN: "test-token",
    YIMU_USER_ID: USER_ID,
    YIMU_STATE_DIR: stateDir,
    YIMU_CACHE_TTL_MS: "0",
    YIMU_TAXONOMY_TTL_MS: "0",
    YIMU_RETRY_DELAY_MS: "1",
    YIMU_SYNC_COOLDOWN_MS: "60000",
  });
  const { createServer } = await import("../src/server.js");
  const { snapshotPath: resolvePath } = await import("../src/store.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  snapshotPath = resolvePath;
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(st);
  client = new Client({ name: "sync-test", version: "0.0.0" });
  await client.connect(ct);
  call = async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? "{}";
    if (res.isError) return { __error: text };
    return JSON.parse(text);
  };
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  month = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
});

test.after(async () => {
  if (client) await client.close();
  if (mock) await mock.close();
  rmSync(stateDir, { recursive: true, force: true });
});

function syncTimes() {
  return mock.state.syncCalls.map((c) => c.time);
}

test("首次同步走全量 time=1，并把快照落盘（0600、不含 token）", async () => {
  const ov = await call("overview", { month });
  assert.ok(ov.month);
  assert.deepEqual(syncTimes(), [1]);

  const file = snapshotPath(USER_ID);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const raw = readFileSync(file, "utf8");
  assert.ok(!raw.includes("test-token"));
  assert.ok(JSON.parse(raw).tables.Bill.length >= 4);
});

test("第二次同步只发增量请求（time 不回到 0/1）", async () => {
  const before = mock.state.syncCalls.length;
  await call("overview", { month });
  const later = mock.state.syncCalls.slice(before);
  assert.ok(later.length > 0);
  assert.ok(later.every((c) => c.time > 1));
  // 删除历史的时间游标必须是毫秒时间戳，不能把 userId 当时间传进去。
  const delCalls = mock.state.requests.filter((r) =>
    r.path.startsWith("/deleteHistory/getDeleteHistory/"),
  );
  assert.ok(delCalls.length > 0);
  for (const r of delCalls) {
    const cursor = Number(r.path.split("/").pop());
    assert.ok(cursor > 1e12, `delete cursor 应为毫秒时间戳，实际 ${cursor}`);
  }
});

test("上游新增账单通过增量同步出现，无需全量", async () => {
  mock.state.bills.push({
    billId: 900000123,
    userId: Number(USER_ID),
    bookId: 1,
    assetId: 2045705021,
    parentCategoryId: 7,
    childCategoryId: 707,
    cost: 3.5,
    time: ms(`${month}-05 10:00`),
    recordTime: Date.now(),
    updateTime: Date.now(),
    billType: 1,
    tags: "[]",
    remark: "增量测试",
    notIntoTotal: false,
    notIntoBudget: false,
    reimbursement: false,
    reimbursementEnd: false,
    fromUserId: 0,
    billShareInfo: "{}",
  });
  const before = mock.state.syncCalls.length;
  const q = await call("query_bills", { keyword: "增量测试" });
  assert.equal(q.count, 1);
  assert.ok(mock.state.syncCalls.slice(before).every((c) => c.time > 1));
});

test("删除历史会从本地快照里移除记录", async () => {
  const target = mock.state.bills.find((b) => b.remark === "增量测试");
  const res = await call("bill_delete", { bill_id: target.billId, confirm: true });
  assert.equal(res.deleted, true);
  const q = await call("query_bills", { keyword: "增量测试" });
  assert.equal(q.count, 0);
  assert.ok(syncTimes().slice(1).every((t) => t > 1));
});

test("本地快照损坏时自动回退全量", async () => {
  writeFileSync(snapshotPath(USER_ID), "{not json");
  mock.state.syncCalls.length = 0;
  const q = await call("query_bills", { month, include_excluded: true });
  assert.ok(q.count > 0);
  assert.deepEqual(syncTimes().slice(0, 1), [1]);
});

test("refresh_cache 会忽略本地状态重新全量", async () => {
  mock.state.syncCalls.length = 0;
  const r = await call("admin", { domain: "system", action: "refresh_cache" });
  assert.equal(r.refreshed, true);
  assert.equal(r.full, true);
  assert.equal(syncTimes()[0], 1);
});

test("服务端限流：友好提示 + 本地冷却，不反复打接口", async () => {
  rmSync(snapshotPath(USER_ID), { force: true });
  mock.state.syncCalls.length = 0;
  mock.state.requests.length = 0;
  mock.state.inject = {
    path: `/updateTime/getUpdateDataPage/${USER_ID}/1`,
    code: 1,
    msg: "too_frequent",
    times: 5,
  };
  const first = await call("overview", { month });
  assert.ok(first.__error && first.__error.includes("云端同步限流"));
  const hits = () => mock.state.requests.filter((r) => r.path.startsWith("/updateTime/getUpdateDataPage/")).length;
  assert.equal(hits(), 1); // 不做无意义重试

  const second = await call("stats", { by: "month", month });
  assert.ok(second.__error && second.__error.includes("云端同步限流"));
  assert.equal(hits(), 1); // 冷却期内不再请求
  mock.state.inject = null;
});

test("登录失效：提示重新扫码登录", async () => {
  mock.state.inject = {
    path: `/updateTime/getUpdateDataPage/${USER_ID}/1`,
    code: 1,
    msg: "token_error",
    times: 1,
  };
  const r = await call("admin", { domain: "system", action: "refresh_cache" });
  mock.state.inject = null;
  assert.ok(r.__error && r.__error.includes("登录已失效"));
});
