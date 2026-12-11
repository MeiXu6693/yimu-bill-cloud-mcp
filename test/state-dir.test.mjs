// 状态目录选择：显式 YIMU_STATE_DIR 优先；HOME 不可写时快照退到临时目录。
import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import path from "node:path";

test("显式 YIMU_STATE_DIR 优先（登录态与快照同一目录）", async () => {
  const saved = process.env.YIMU_STATE_DIR;
  process.env.YIMU_STATE_DIR = path.join(tmpdir(), "yimu-explicit");
  const mod = await import(`../src/state-dir.js?explicit=${Date.now()}`);
  assert.equal(mod.stateDir(), process.env.YIMU_STATE_DIR);
  assert.equal(mod.snapshotDir(), process.env.YIMU_STATE_DIR);
  if (saved === undefined) delete process.env.YIMU_STATE_DIR;
  else process.env.YIMU_STATE_DIR = saved;
});

test("HOME 不可写时快照目录退到临时目录", async () => {
  const savedHome = process.env.HOME;
  const saved = process.env.YIMU_STATE_DIR;
  delete process.env.YIMU_STATE_DIR;
  process.env.HOME = "/proc/yimu-no-such-home"; // mkdir 必失败
  try {
    const mod = await import(`../src/state-dir.js?fallback=${Date.now()}`);
    const dir = mod.snapshotDir();
    assert.ok(dir.startsWith(tmpdir()), `应退到 ${tmpdir()}，实际 ${dir}`);
  } finally {
    process.env.HOME = savedHome;
    if (saved !== undefined) process.env.YIMU_STATE_DIR = saved;
  }
});
