// 0.2.2 契约：逐条写入结果、丢行识别、账户/投资、退款、区间语义、实体字段校验。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMock } from "./mock-server.mjs";

const stateDir = mkdtempSync(path.join(tmpdir(), "yimu-contract-"));

let mock;
let call;
let client;
let month;

function balance(name) {
  const a = mock.state.assets.find((x) => x.assetName === name);
  return Math.round((Number(a.assetNumber) + Number.EPSILON) * 100) / 100;
}

function seedBill({ billId, cost, remark, assetId = 2045705021, parentCategoryId = 7, childCategoryId = 707 }) {
  const b = {
    id: 0, parentCategoryId, childCategoryId, remark, cost, time: 1793000000000 + (billId % 1000),
    recordTime: Date.now(), inAssetTime: 0, poiAddress: null, totalAddress: null, billType: 1,
    userId: 1469378, bookId: 1, billId, updateTime: Date.now(), tags: "[]",
    assetId, reimbursement: false, reimbursementEnd: false, fromUserId: 0,
    billShareInfo: "{}", notIntoTotal: false, notIntoBudget: false, currencyInfo: null,
    currencyAssetNumber: 0, discountNumber: 0, currencyDiscountNumber: 0,
  };
  mock.state.bills.push(b);
  return b;
}

test.before(async () => {
  mock = await createMock();
  Object.assign(process.env, {
    YIMU_MOCK_BASE: mock.base,
    YIMU_TOKEN: "test-token",
    YIMU_USER_ID: "1469378",
    YIMU_STATE_DIR: stateDir,
    YIMU_CACHE_TTL_MS: "0",
    YIMU_TAXONOMY_TTL_MS: "600000",
    YIMU_RETRY_DELAY_MS: "1",
    YIMU_WRITE_VERIFY_MS: "1500",
  });
  const { createServer } = await import("../src/server.js");
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(st);
  client = new Client({ name: "contract-test", version: "0.0.0" });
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

const item = (over = {}) => ({
  account: "支付宝",
  category: "食品餐饮-午餐",
  amount: 1.5,
  time: `${month}-15 12:00`,
  ...over,
});

test("bill_id 越界在参数层被拒，报错含范围", async () => {
  const tooBig = await call("bill_add", { ...item(), bill_id: 2147483647 });
  assert.ok(tooBig.__error && /2147483646|less than or equal/.test(tooBig.__error), tooBig.__error);
  const tooSmall = await call("bill_add", { ...item(), bill_id: 99 });
  assert.ok(tooSmall.__error && /100000000|greater than or equal/.test(tooSmall.__error), tooSmall.__error);
});

test("bills_add：服务端丢一行会单条重试并收敛", async () => {
  mock.state.dropOnce.add(900000002);
  const before = balance("支付宝");
  const ids = [900000001, 900000002, 900000003];
  const res = await call("bills_add", { bills: ids.map((id) => ({ ...item(), bill_id: id, amount: 1 })) });
  assert.equal(res.__error, undefined);
  assert.equal(res.summary.created, 3);
  assert.equal(res.summary.rejected, 0);
  assert.equal(res.complete, true);
  assert.equal(res.results.filter((r) => r.status === "created").length, 3);
  assert.equal(round2(balance("支付宝")), round2(before - 3));
});

test("bills_add：永久丢行进入 rejected，余额只按确认项调整", async () => {
  mock.state.dropBills.add(900000012);
  const before = balance("支付宝");
  const ids = [900000011, 900000012, 900000013];
  const res = await call("bills_add", { bills: ids.map((id) => ({ ...item(), bill_id: id, amount: 1 })) });
  assert.equal(res.summary.created, 2);
  assert.equal(res.summary.rejected, 1);
  assert.equal(res.complete, false);
  assert.equal(res.verified, false);
  const rejected = res.results.find((r) => r.status === "rejected");
  assert.equal(rejected.bill_id, 900000012);
  assert.ok(/未在|拒绝|限制/.test(rejected.reason));
  assert.equal(res.errors[0].bill_id, 900000012);
  // 只有 2 笔落库 → 余额只减 2
  assert.equal(round2(balance("支付宝")), round2(before - 2));
  mock.state.dropBills.delete(900000012);
});

test("bills_add：单条非法（分类不存在）不影响其余条目", async () => {
  const before = balance("支付宝");
  const res = await call("bills_add", { bills: [
    { ...item(), bill_id: 900000021, amount: 1 },
    { ...item(), bill_id: 900000022, category: "不存在的分类", amount: 1 },
  ] });
  assert.equal(res.summary.created, 1);
  assert.equal(res.summary.invalid, 1);
  assert.equal(res.complete, false);
  assert.ok(/找不到分类/.test(res.errors[0].reason));
  assert.equal(round2(balance("支付宝")), round2(before - 1));
});

test("bills_add：同批重复 bill_id 只落一次", async () => {
  const res = await call("bills_add", { bills: [
    { ...item(), bill_id: 900000031, amount: 1 },
    { ...item(), bill_id: 900000031, amount: 1 },
  ] });
  assert.equal(res.summary.created, 1);
  assert.equal(res.summary.invalid, 1);
  assert.ok(/重复/.test(res.errors[0].reason));
});

test("accounts：投资持仓与 transferable；转账到基金/报销账户报明确错误", async () => {
  mock.state.stockAssets.push({
    id: 1, userId: 1469378, stockAssetId: 1044113500, name: "天弘中证全指证券公司ETF发起式联接C",
    assetType: 20, code: "of011118", primeCost: 1.5, primeNum: 100, groupName: "基金", hide: false,
    updateTime: Date.now(),
  });
  const acc = await call("accounts", {});
  const funds = acc.funds.find((f) => f.name === "微信钱包");
  assert.equal(funds.transferable, true);
  const holding = acc.investments.holdings.find((h) => h.name.includes("天弘中证"));
  assert.ok(holding, "accounts 应列出投资持仓");
  assert.equal(holding.transferable, false);

  const toFund = await call("transfer_add", { from: "微信钱包", to: "天弘中证全指证券公司ETF发起式联接C", amount: 1 });
  assert.ok(toFund.__error && /投资账户/.test(toFund.__error) && /不支持/.test(toFund.__error), toFund.__error);

  const toReimb = await call("transfer_add", { from: "微信钱包", to: "公司报销", amount: 1 });
  assert.ok(toReimb.__error && /报销/.test(toReimb.__error) && /不支持/.test(toReimb.__error), toReimb.__error);
});

test("写后立刻读：accounts 余额已更新（taxonomy 缓存被失效）", async () => {
  await call("accounts", {}); // 预热 taxonomy 缓存
  const before = balance("微信钱包");
  const res = await call("bill_add", { ...item({ account: "微信钱包", amount: 2 }), bill_id: 900000041 });
  assert.equal(res.__error, undefined);
  assert.equal(res.assets_after["微信钱包"], round2(before - 2));
  const acc = await call("accounts", {});
  const funds = acc.funds.find((f) => f.name === "微信钱包");
  assert.equal(funds.balance, round2(before - 2));
});

test("退款：query_bills 带 refunded，report refunds 可核对", async () => {
  const rf = await call("admin", {
    domain: "payment", action: "refund", confirm: true,
    params: { bill_id: 111111111, amount: 3, to_account: "微信钱包", remark: "退款核对" },
  });
  assert.equal(rf.__error, undefined);
  const q = await call("query_bills", { month, keyword: "午餐", limit: 5 });
  const bill = q.bills.find((b) => b.bill_id === 111111111);
  assert.equal(bill.refunded, 3);
  assert.equal(bill.refund_count, 1);
  assert.equal(bill.net, round2(bill.cost - 3));
  const list = await call("report", { type: "refunds", month });
  assert.ok(list.items.some((x) => x.bill_id === 111111111 && x.amount === 3));
});

test("区间语义：month 优先、from>to 报错、overview 拒绝 from/to", async () => {
  const byMonth = await call("stats", { by: "category", month });
  const same = await call("stats", { by: "category", month, from: `${month}-01`, to: `${month}-28` });
  assert.equal(same.count, byMonth.count);
  const bad = await call("stats", { by: "category", from: `${month}-28`, to: `${month}-01` });
  assert.ok(bad.__error && /不能晚于/.test(bad.__error));
  const ov = await call("overview", { from: `${month}-01` });
  assert.ok(ov.__error && /只支持 month/.test(ov.__error));
});

test("admin entity：child_category 缺字段有明确提示，补齐后落库", async () => {
  const bad = await call("admin", {
    domain: "entity", action: "save", type: "child_category",
    entity: { categoryName: "测试子类" },
  });
  assert.ok(bad.__error && /parentCategoryId/.test(bad.__error), bad.__error);
  const ok = await call("admin", {
    domain: "entity", action: "save", type: "child_category",
    entity: { categoryId: 700001, categoryName: "测试子类", parentCategoryId: 7 },
  });
  assert.equal(ok.saved, true);
  const cats = await call("report", { type: "categories" });
  const parent = cats.parents.find((p) => p.id === 7);
  assert.ok(parent.children.some((c) => c.name === "测试子类"));
});

test("admin system schema 返回契约表", async () => {
  const s = await call("admin", { domain: "system", action: "schema" });
  assert.deepEqual(s.entity.child_category.required, ["categoryName", "parentCategoryId"]);
  assert.ok(s.entity.asset.required.includes("assetNumber"));
  assert.deepEqual(s.bill_id_range, [100000000, 2147483646]);
  assert.ok(s.params.refund.required.includes("bill_id"));
});

function round2(v) {
  return Math.round((Number(v) + Number.EPSILON) * 100) / 100;
}
