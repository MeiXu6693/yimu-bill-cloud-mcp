// 运行配置：优先 YIMU_TOKEN；没有时加载独立 MCP 自己保存的登录态。
// 插件模式始终注入 YIMU_TOKEN，因此不会读取/写入这里的 auth store。
import { loadStoredAuth } from "./auth-store.js";

function jwtAudience(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split(".")[1] || "", "base64url").toString("utf8"));
    return payload.aud || payload.userId || "";
  } catch {
    return "";
  }
}

const envToken = String(process.env.YIMU_TOKEN || "");
const stored = envToken ? null : loadStoredAuth();
const token = envToken || stored?.token || "";

/** true = 由 MCP 自己管理登录（无 YIMU_TOKEN），需要注册登录工具。 */
export const AUTH_MANAGED = envToken === "";

/** 读非负数字环境变量；0 是合法值（测试用它关掉缓存）。 */
function num(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export const CONFIG = {
  token,
  userId: String(process.env.YIMU_USER_ID || stored?.userId || jwtAudience(token)),
  timeoutMs: num(process.env.YIMU_TIMEOUT_MS, 30000) || 30000,
  mockBase: String(process.env.YIMU_MOCK_BASE || ""),
  // 快照内存缓存：同一轮对话里的多次读工具共享一次同步。
  cacheTtlMs: num(process.env.YIMU_CACHE_TTL_MS, 30000),
  taxonomyTtlMs: num(process.env.YIMU_TAXONOMY_TTL_MS, 600000),
  // 本地快照超过这个时长就重新全量拉一次，作为数据漂移兜底。
  fullRefreshMs: num(process.env.YIMU_FULL_REFRESH_MS, 24 * 3600 * 1000),
  // 服务端返回 too_frequent 后，本地冷却这么久再发同步请求。
  syncCooldownMs: num(process.env.YIMU_SYNC_COOLDOWN_MS, 60000),
  // 首次全量快照约 300KB，经代理时可能较慢，单独给更长超时。
  bootstrapTimeoutMs: num(process.env.YIMU_BOOTSTRAP_TIMEOUT_MS, 120000),
  // 批量写入的分批大小（服务端对超大批量的处理不完全可靠，默认 50 便于逐批校验）。
  writeChunk: Math.max(1, Math.min(num(process.env.YIMU_WRITE_CHUNK, 50) || 50, 100)),
  // 写入后回读确认的最长等待（毫秒）。
  writeVerifyMs: num(process.env.YIMU_WRITE_VERIFY_MS, 15000),
};
