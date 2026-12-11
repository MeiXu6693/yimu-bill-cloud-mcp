// 快照缓存：读工具/校验/更新共用。
//
// - 内存 TTL 内直接复用，避免同一轮对话反复打同步接口；
// - 过期后走增量同步（见 sync.js），只拉变更；
// - 单飞：并发调用共享同一次同步；
// - 服务端限流（too_frequent）时进入本地冷却期，期间不再发请求。
import { CONFIG } from "./config.js";
import { YimuError } from "./client.js";
import { syncSnapshot } from "./sync.js";

const state = { at: 0, data: null, loading: null, cooldownUntil: 0 };

const RATE_LIMIT_MESSAGE = "云端同步限流，请约 1 分钟后再试";

function rateLimited() {
  const error = new YimuError(RATE_LIMIT_MESSAGE);
  error.reason = "too_frequent";
  return error;
}

/**
 * 取快照。
 * @param {{ force?: boolean, full?: boolean }} options force 忽略 TTL；full 忽略本地状态重新全量。
 */
export async function snapshot({ force = false, full = false } = {}) {
  const now = Date.now();
  if (!full && !force && state.data && now - state.at < CONFIG.cacheTtlMs) return state.data;
  if (state.loading) {
    if (!full) return state.loading;
    // 全量请求不跟增量请求合并，等它结束再自己拉一次。
    await state.loading.catch(() => {});
  }
  if (!full && now < state.cooldownUntil) throw rateLimited();

  state.loading = (async () => {
    try {
      const data = await syncSnapshot({ full });
      state.data = data;
      state.at = Date.now();
      state.cooldownUntil = 0;
      return data;
    } catch (error) {
      if (error && error.reason === "too_frequent") {
        state.cooldownUntil = Date.now() + CONFIG.syncCooldownMs;
      }
      throw error;
    }
  })().finally(() => {
    state.loading = null;
  });
  return state.loading;
}

export function invalidate() {
  state.at = 0;
}

/**
 * 写后回读：指数退避地强制同步，直到 predicate 成立。
 * 每次都是增量请求（通常几十字节），不再 1 秒一次打全量。
 */
export async function waitFor(predicate, { timeoutMs = 8000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const delays = [300, 700, 1500, 3000];
  let attempt = 0;
  for (;;) {
    const snap = await snapshot({ force: true });
    if (predicate(snap)) return snap;
    if (Date.now() >= deadline) throw new Error("云端写入后回读超时（可能是网页端数据延迟）");
    const delay = delays[Math.min(attempt, delays.length - 1)];
    attempt += 1;
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}
