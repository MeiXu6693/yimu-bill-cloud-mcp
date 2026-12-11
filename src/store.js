// 本地账本快照 + 增量同步游标。
//
// 目的：把「每次读都拉 278KB 全量」换成「首次拉一次全量、之后只拉变更」，
// 既减少服务端压力，也让同步接口限流（code=1 too_frequent）不再影响读工具。
//
// 安全：文件含账本明细，按 0600 存放、目录 0700、原子写入；文件内不含 token，
// 与 auth.json 分开；`logout` 会一并删除。`YIMU_STATE_DIR` 仅用于测试/容器隔离。
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { CONFIG } from "./config.js";
import { snapshotDir } from "./state-dir.js";

const FORMAT = 1;

/** 快照文件名只允许安全字符，避免 userId 里出现路径分隔符。 */
export function snapshotPath(userId) {
  const id = String(userId ?? "").replace(/[^0-9A-Za-z_-]/g, "");
  return path.join(snapshotDir(), `snapshot-${id || "unknown"}.json`);
}

/**
 * 是否允许落盘。mock 模式下除非显式指定状态目录，否则只在内存里跑，
 * 避免测试把假数据写进真实用户的快照目录。
 */
export function persistenceEnabled() {
  return !CONFIG.mockBase || Boolean(process.env.YIMU_STATE_DIR);
}

/** 读取本地快照；不存在、损坏、格式/用户不匹配时返回 null。 */
export function loadSnapshotState(userId) {
  if (!persistenceEnabled()) return null;
  try {
    const parsed = JSON.parse(readFileSync(snapshotPath(userId), "utf8"));
    if (!parsed || parsed.format !== FORMAT) return null;
    if (String(parsed.userId) !== String(userId)) return null;
    if (!parsed.tables || typeof parsed.tables !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 原子写入本地快照；失败不抛出（读路径不应因磁盘问题中断）。 */
export function saveSnapshotState(userId, state) {
  if (!persistenceEnabled()) return false;
  const file = snapshotPath(userId);
  try {
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const payload = {
      format: FORMAT,
      userId: String(userId),
      cursor: Number(state.cursor) || 0,
      deleteCursor: Number(state.deleteCursor) || 0,
      savedAt: Date.now(),
      tables: state.tables || {},
    };
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(payload), { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, file);
    chmodSync(file, 0o600);
    return true;
  } catch {
    return false;
  }
}

/** 删除本地快照（退出登录、切换用户时调用）。 */
export function clearSnapshotState(userId) {
  if (!userId) return;
  try {
    rmSync(snapshotPath(userId), { force: true });
  } catch {
    /* 静默：删不掉不影响后续流程 */
  }
}
