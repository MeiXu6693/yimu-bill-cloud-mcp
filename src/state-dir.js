// 状态目录的唯一来源：登录态（auth.json）与账本快照（snapshot-*.json）。
// `YIMU_STATE_DIR` 仅用于测试/容器隔离，不是面向用户的配置项。
import { accessSync, constants, mkdirSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";

/** 首选状态目录；登录态只写这里（token 不落临时目录）。 */
export function stateDir() {
  return (
    process.env.YIMU_STATE_DIR ||
    path.join(
      process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state"),
      "yimu-bill-cloud-mcp",
    )
  );
}

let snapshotRoot = null;

/**
 * 账本快照目录：优先 stateDir()。
 * 容器里 HOME 常被挂成只读（DSH 默认就是），此时退到系统临时目录——
 * 快照只是缓存，丢了会重新全量拉一次，不像 token 那样必须常驻。
 */
export function snapshotDir() {
  if (snapshotRoot) return snapshotRoot;
  if (process.env.YIMU_STATE_DIR) {
    snapshotRoot = process.env.YIMU_STATE_DIR;
    return snapshotRoot;
  }
  const preferred = stateDir();
  if (writable(preferred)) {
    snapshotRoot = preferred;
    return snapshotRoot;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const fallback = path.join(tmpdir(), `yimu-bill-cloud-mcp-${uid}`);
  if (writable(fallback)) {
    snapshotRoot = fallback;
    process.stderr.write(
      `[yimu-bill-cloud] 状态目录不可写，账本快照改存 ${fallback}（重启后会重新全量同步一次）\n`,
    );
    return snapshotRoot;
  }
  snapshotRoot = preferred;
  return snapshotRoot;
}

function writable(dir) {
  // 先找到最近的已存在祖先确认可写，再建目录。
  // 直接对未知路径 mkdir（例如 /proc 下）在部分文件系统会卡住。
  let current = dir;
  for (;;) {
    let stat;
    try {
      stat = statSync(current);
    } catch (error) {
      if (error && error.code === "ENOENT") {
        const parent = path.dirname(current);
        if (parent === current) return false;
        current = parent;
        continue;
      }
      return false;
    }
    if (!stat.isDirectory()) return false;
    try {
      accessSync(current, constants.W_OK);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  }
}
