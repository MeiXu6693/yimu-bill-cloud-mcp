// 官方网页 API 客户端：复用上游 MIT 的 api.js（vendor/），
// 提供本项目需要的薄封装；测试时通过 YIMU_MOCK_BASE 把域名重写到本地 mock。
import { YimuClient, normalizeBill, YimuError } from "../vendor/api.js";
import { CONFIG } from "./config.js";

const realFetch = globalThis.fetch.bind(globalThis);
const fetchImpl = CONFIG.mockBase
  ? (url, opts) => realFetch(String(url).replace("https://yimubill.com", CONFIG.mockBase), opts)
  : undefined;

export const client = new YimuClient({
  baseUrl: "https://yimubill.com/api",
  token: CONFIG.token,
  userId: CONFIG.userId,
  timeoutMs: CONFIG.timeoutMs,
  fetchImpl,
});

/** 登录成功后把 vendor client 的 token/userId 同步给工具层。 */
export function syncConfigFromClient() {
  CONFIG.token = client.token;
  CONFIG.userId = client.userId;
}

/** 清除内存登录态（auth store 由 tools/auth.js 负责删除）。 */
export function clearAuth() {
  client.token = "";
  client.userToken = "";
  client.userId = "";
  CONFIG.token = "";
  CONFIG.userId = "";
}

// 瞬时失败自动重试：网络错误/超时/HTTP 5xx；写请求额外重试 code=1（服务端偶发）。
// 重试耗尽后抛出“人话”错误，不把底层 code/堆栈暴露给模型与用户；YIMU_DEBUG=1 才写 stderr。
const RETRY_ATTEMPTS = Math.max(1, Number(process.env.YIMU_RETRY_ATTEMPTS || 3));
const RETRY_DELAY_MS = Math.max(1, Number(process.env.YIMU_RETRY_DELAY_MS || 300));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function failureKind(message, method) {
  const m = String(message || "");
  if (/网络请求失败|fetch failed|ECONN|ETIMEDOUT|EAI_AGAIN|socket hang up|aborted|超时/i.test(m)) return "network";
  // 代理/中间层截断大响应时会拿到半截 JSON，按网络瞬时故障重试。
  if (/响应不是有效 JSON/.test(m)) return "network";
  if (/HTTP 5\d\d/.test(m)) return "server";
  if (String(method).toUpperCase() === "POST" && /请求失败 \(code=1\)/.test(m)) return "write";
  return null;
}

function friendlyError(kind) {
  const suffix = `（已自动重试 ${RETRY_ATTEMPTS} 次）`;
  if (kind === "network") return new YimuError("云端网络暂时不可用" + suffix + "，请稍后再试");
  if (kind === "server") return new YimuError("云端服务暂时不可用" + suffix + "，请稍后再试");
  return new YimuError("云端写入暂时失败" + suffix + "，请稍后再试");
}

// 服务端两种固定原因单独给「人话」：限流不自重试（越重试越糟），登录失效让用户重扫。
function reasonError(reason) {
  const message =
    reason === "too_frequent"
      ? "云端同步限流，请约 1 分钟后再试"
      : reason === "token_error"
        ? "登录已失效，请重新扫码登录"
        : "";
  if (!message) return null;
  const error = new YimuError(message);
  error.reason = reason;
  return error;
}

const originalRequest = client.request.bind(client);
client.request = async (method, path, opts = {}) => {
  if (!client.token && !/^\/scanLogin\//.test(path)) {
    throw new YimuError("尚未登录，请先调用 login_start 扫码");
  }
  let lastError;
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt += 1) {
    try {
      return await originalRequest(method, path, opts);
    } catch (e) {
      lastError = e;
      const mapped = reasonError(e && e.reason);
      if (mapped) throw mapped;
      const kind = failureKind(e && e.message, method);
      if (!kind) throw e;
      if (attempt >= RETRY_ATTEMPTS) throw friendlyError(kind);
      if (process.env.YIMU_DEBUG === "1") {
        process.stderr.write(`[yimu-bill-cloud] retry ${attempt}/${RETRY_ATTEMPTS} ${method} ${path}: ${e.message}\n`);
      }
      await sleep(RETRY_DELAY_MS * attempt);
    }
  }
  throw lastError;
};

export { YimuError };

export async function getAssets() {
  const r = await client.getAsset(CONFIG.userId, 0);
  return Array.isArray(r) ? r : [];
}

export async function getSnapshot() {
  // 兼容接口：内部同步请用 sync.js（增量）。这里不再用 time=0——服务端对全量同步限流。
  const r = await client.getUpdateDataPage(CONFIG.userId, 1);
  return r && typeof r === "object" ? r : {};
}

/** 同步分页：`time` 为上次的 syncTime（首次用 1）；返回原始 result（含 syncTime/hasMoreData）。 */
export async function getSyncPage(time = 1, { timeoutMs } = {}) {
  const r = await client.request("GET", "/updateTime/getUpdateDataPage/{userId}/{time}", {
    params: { userId: CONFIG.userId, time },
    timeoutMs,
  });
  return r && typeof r === "object" ? r : null;
}

export async function saveBill(bill) {
  return client.addOrUpdateBill(normalizeBill(bill));
}

export async function saveBills(bills) {
  return client.addOrUpdateBillList(bills.map(normalizeBill));
}

export async function deleteBill(billId) {
  return client.deleteBill(String(billId), CONFIG.userId);
}

export async function saveEntity(domain, action, entity) {
  return client.addOrUpdateEntity(domain, action, entity);
}

export async function getBillCount() {
  return client.getBillCount(CONFIG.userId);
}

export async function getBookBills(bookId, page = 0) {
  return client.getAccountBillPage(CONFIG.userId, bookId, page);
}

export async function getDeleteHistory(time = 0) {
  return client.getDeleteHistory(CONFIG.userId, time);
}

export async function getShareAccounts() {
  return client.getShareAccount(CONFIG.userId);
}

export async function getAccountMembers(bookId) {
  return client.getAccountMember(CONFIG.userId, bookId);
}

export async function getCategoriesInfo() {
  return client.getCategoryInfo(CONFIG.userId);
}

export async function getCurrency() {
  return client.getCurrencyData(CONFIG.userId);
}

export async function parseBillText(text) {
  return client.parseBillText(CONFIG.userId, encodeURIComponent(text));
}

export async function syncStart() {
  return client.syncStart();
}

export async function syncEnd(sessionId) {
  return client.syncEnd(sessionId);
}
