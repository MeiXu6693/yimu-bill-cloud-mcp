// 增量同步：本地快照 + 游标 + 删除历史，尽量少打服务端同步接口。
//
// 与网页端 `updateByTime()` / `processDeleteHistory()` 对齐：
//   1. 首次（或本地状态过期/损坏）：拉一次全量。这里用 `time=1`（等价全量，但走的是
//      普通增量通道）；官方网页端首次用的 `time=0` 会被服务端限流（code=1 too_frequent）。
//   2. 之后：先拉删除历史，再按游标拉变更，按主键合并。
//   3. 游标回退 OVERLAP_MS：覆盖客户端/服务端时钟差，以及本进程刚写入的账单
//      （写入的 updateTime 取自本机时钟，可能早于服务端返回的 syncTime）。
//   4. 本地状态超过 fullRefreshMs 时重新全量，作为数据漂移的兜底。
import { CONFIG } from "./config.js";
import { getDeleteHistory, getSyncPage } from "./client.js";
import { loadSnapshotState, saveSnapshotState } from "./store.js";

/** 快照里各表的主键字段（来自网页端 mergeData 的第三个参数）。 */
export const TABLE_PK = {
  Bill: "billId",
  Asset: "assetId",
  AccountBook: "accountBookId",
  Tag: "tagId",
  ParentCategory: "categoryId",
  ChildCategory: "categoryId",
  Transfer: "transferId",
  Lend: "lendId",
  StockAsset: "stockAssetId",
  Reimbursement: "reimbursementId",
  Refund: "refundId",
  AssetHistory: "assetHistoryId",
  AssetIncome: "assetIncomeId",
  Budget: "budgetId",
  BillFile: "fileId",
  BillImport: "importId",
};

/** 删除历史的 tableType → 快照表名（网页端 `ye` 常量）。 */
export const DELETE_TABLE = {
  1: "Bill",
  2: "Tag",
  6: "Asset",
  8: "AccountBook",
  9: "Reimbursement",
  10: "BillFile",
  12: "Transfer",
  15: "AssetHistory",
  16: "Lend",
  19: "Budget",
  21: "ParentCategory",
  22: "ChildCategory",
  23: "Refund",
  27: "StockAsset",
  33: "AssetIncome",
};

const OVERLAP_MS = 10_000;
const PAGE_LIMIT = 50;
const SAVE_INTERVAL_MS = 5 * 60 * 1000;

function cloneTables(tables) {
  const out = {};
  for (const [name, rows] of Object.entries(tables || {})) {
    out[name] = Array.isArray(rows) ? rows.slice() : rows;
  }
  return out;
}

/** 按主键合并一页；返回是否有变化。`delete: true` 的条目视为删除。 */
function mergeTable(tables, name, rows) {
  const pk = TABLE_PK[name];
  if (!pk || !Array.isArray(rows) || rows.length === 0) return false;
  const map = new Map();
  for (const row of tables[name] || []) {
    const id = Number(row && row[pk]);
    if (Number.isFinite(id)) map.set(id, row);
  }
  let changed = false;
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const id = Number(row[pk]);
    if (!Number.isFinite(id)) continue;
    if (row.delete === true) {
      if (map.delete(id)) changed = true;
      continue;
    }
    map.set(id, row);
    changed = true;
  }
  if (changed) tables[name] = [...map.values()];
  return changed;
}

function applyPage(tables, page) {
  if (!page || typeof page !== "object") return false;
  let changed = false;
  for (const name of Object.keys(TABLE_PK)) {
    if (mergeTable(tables, name, page[name])) changed = true;
  }
  return changed;
}

function applyDeletes(tables, entries) {
  if (!Array.isArray(entries) || entries.length === 0) return false;
  let changed = false;
  for (const entry of entries) {
    const name = DELETE_TABLE[Number(entry && entry.tableType)];
    const pk = name && TABLE_PK[name];
    const id = Number(entry && entry.typeId);
    if (!pk || !Number.isFinite(id)) continue;
    const rows = tables[name];
    if (!Array.isArray(rows)) continue;
    const next = rows.filter((row) => Number(row[pk]) !== id);
    if (next.length !== rows.length) {
      tables[name] = next;
      changed = true;
    }
  }
  return changed;
}

/**
 * 从游标开始翻页拉取并合并；返回 { changed, syncTime }。
 * 服务端异常（无 syncTime / 游标不前进）时立即停止，避免死循环。
 */
async function pullSince(userId, cursor, tables, requestOptions = {}) {
  let changed = false;
  let syncTime = Number(cursor) || 0;
  let next = Number(cursor) || 0;
  for (let pageNo = 0; pageNo < PAGE_LIMIT; pageNo += 1) {
    const page = await getSyncPage(next, requestOptions);
    if (!page || typeof page !== "object") break;
    if (applyPage(tables, page)) changed = true;
    if (Number(page.syncTime) > 0) syncTime = Number(page.syncTime);
    if (!page.hasMoreData) break;
    if (!(Number(page.syncTime) > next)) break;
    next = Number(page.syncTime);
  }
  return { changed, syncTime };
}

function nextCursor(previous, syncTime) {
  const floor = Number(previous) || 0;
  if (!(syncTime > 0)) return floor;
  return Math.max(floor, syncTime - OVERLAP_MS);
}

/**
 * 取一份最新的快照数据（表名 → 记录数组）。
 * @param {{ full?: boolean }} options full=true 时忽略本地状态，重新全量拉取。
 */
export async function syncSnapshot({ full = false } = {}) {
  const userId = String(CONFIG.userId || "");
  if (!userId) throw new Error("缺少 userId，无法同步账本");

  const persisted = full ? null : loadSnapshotState(userId);
  const usable =
    persisted && Date.now() - Number(persisted.savedAt || 0) <= CONFIG.fullRefreshMs;

  if (!usable) {
    const tables = {};
    const { syncTime } = await pullSince(userId, 1, tables, {
      timeoutMs: CONFIG.bootstrapTimeoutMs,
    });
    saveSnapshotState(userId, {
      tables,
      cursor: nextCursor(0, syncTime),
      deleteCursor: Math.max(0, Date.now() - OVERLAP_MS),
    });
    return tables;
  }

  const tables = cloneTables(persisted.tables);
  const deletes = await getDeleteHistory(Number(persisted.deleteCursor || 0));
  let changed = applyDeletes(tables, deletes);

  const cursor = Number(persisted.cursor || 0);
  const pulled = await pullSince(userId, cursor, tables);
  if (pulled.changed) changed = true;

  const state = {
    tables,
    cursor: nextCursor(cursor, pulled.syncTime),
    deleteCursor: Math.max(0, Date.now() - OVERLAP_MS),
  };
  const stale = Date.now() - Number(persisted.savedAt || 0) > SAVE_INTERVAL_MS;
  if (changed || stale) saveSnapshotState(userId, state);
  return tables;
}
