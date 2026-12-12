// 读视图：把云端快照加工成 App MCP 对等的查询/统计/概览/账户/流水/预算。
// 统计口径与 App 一致：默认排除「不计入收支」和「报销中」的账单。
import { round2, ValidationError } from "./validate.js";
import { assetById, categoryInfo, tagNames, resolveAccount, resolveCategory, resolveTag, resolveBook, tax } from "./taxonomy.js";

export const TZ_MS = 8 * 3600 * 1000;
const pad = (n) => String(n).padStart(2, "0");
export function shifted(ms) { return new Date(Number(ms) + TZ_MS); }
export function fmtDate(ms) { const d = shifted(ms); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; }
export function fmtTime(ms) { const d = shifted(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`; }
export function fmtDateTime(ms) { return `${fmtDate(ms)} ${fmtTime(ms)}`; }
export function currentMonth() { const d = shifted(Date.now()); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`; }
export function monthRange(month) {
  const [y, m] = String(month).split("-").map(Number);
  const start = Date.UTC(y, m - 1, 1) - TZ_MS;
  const end = Date.UTC(y, m, 1) - TZ_MS - 1;
  return [start, end];
}
export function dateStartMs(s) { const [y, m, d] = String(s).split("-").map(Number); return Date.UTC(y, m - 1, d) - TZ_MS; }
export function dateEndMs(s) { return dateStartMs(s) + 86400000 - 1; }

export function isIncomeBill(bill) { return Number(bill.parentCategoryId) === 9; }
export function billTags(bill) {
  if (!bill.tags) return [];
  try {
    const arr = typeof bill.tags === "string" ? JSON.parse(bill.tags) : bill.tags;
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch { return []; }
}
export function inScope(bill, includeExcluded = false) {
  if (includeExcluded) return true;
  if (bill.notIntoTotal) return false;
  if (bill.reimbursement && !bill.reimbursementEnd) return false;
  return true;
}

export async function filterBills(snap, f = {}) {
  let list = (snap.Bill || []).slice();
  if (!f.include_excluded) list = list.filter((b) => inScope(b, false));
  let start;
  let end;
  if (f.month) [start, end] = monthRange(f.month);
  else {
    for (const key of ["from", "to"]) {
      if (f[key] !== undefined && f[key] !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(f[key]))) {
        throw new ValidationError(`${key} 必须是 yyyy-MM-dd（当前：${f[key]}）`);
      }
    }
    if (f.from) start = dateStartMs(f.from);
    if (f.to) end = dateEndMs(f.to);
    if (start !== undefined && end !== undefined && start > end) {
      throw new ValidationError(`from（${f.from}）不能晚于 to（${f.to}）`);
    }
  }
  if (start !== undefined) list = list.filter((b) => Number(b.time) >= start);
  if (end !== undefined) list = list.filter((b) => Number(b.time) <= end);
  if (f.account) {
    const a = await resolveAccount(f.account);
    list = list.filter((b) => Number(b.assetId) === a.id);
  }
  if (f.category) {
    const c = await resolveCategory(f.category);
    list = list.filter((b) => Number(b.parentCategoryId) === c.parentCategoryId
      && (c.childCategoryId ? Number(b.childCategoryId) === c.childCategoryId : true));
  }
  if (f.type === "income") list = list.filter(isIncomeBill);
  else if (f.type === "expense") list = list.filter((b) => !isIncomeBill(b));
  if (f.tag) {
    const t = await resolveTag(f.tag);
    list = list.filter((b) => billTags(b).includes(String(t.id)));
  }
  if (f.keyword) {
    const kw = String(f.keyword).toLowerCase();
    list = list.filter((b) => String(b.remark || "").toLowerCase().includes(kw));
  }
  if (f.min_amount !== undefined) list = list.filter((b) => Number(b.cost) >= Number(f.min_amount));
  if (f.max_amount !== undefined) list = list.filter((b) => Number(b.cost) <= Number(f.max_amount));
  if (f.book) {
    const bk = await resolveBook(f.book);
    list = list.filter((b) => Number(b.bookId) === bk.id);
  }
  list.sort((a, b) => Number(b.time) - Number(a.time));
  return list;
}

/** billId → {amount, count}：退款金额汇总（App 里一笔账单可多次部分退款）。 */
export function refundSummary(snap) {
  const map = new Map();
  for (const r of snap.Refund || []) {
    const id = Number(r.billId);
    const cur = map.get(id) || { amount: 0, count: 0 };
    cur.amount = round2(cur.amount + Number(r.refundNum || 0));
    cur.count += 1;
    map.set(id, cur);
  }
  return map;
}

export async function compactBill(b, refunds) {
  const { parentName, childName } = await categoryInfo(b.parentCategoryId, b.childCategoryId);
  const acc = await assetById(b.assetId);
  const tnames = await tagNames(billTags(b));
  const cost = round2(b.cost);
  const discount = round2(b.discountNumber || 0);
  const refund = refunds ? refunds.get(Number(b.billId)) : null;
  return {
    bill_id: Number(b.billId),
    time: fmtDateTime(b.time),
    cost,
    discount,
    original: round2(cost + discount),
    type: isIncomeBill(b) ? "income" : "expense",
    account: acc ? acc.name : String(b.assetId),
    category: parentName,
    sub_category: childName,
    remark: b.remark || "",
    tags: tnames,
    not_into_total: Boolean(b.notIntoTotal),
    not_into_budget: Boolean(b.notIntoBudget),
    reimbursement: Boolean(b.reimbursement),
    reimbursement_end: Boolean(b.reimbursementEnd),
    asset_id: Number(b.assetId),
    parent_category_id: Number(b.parentCategoryId),
    child_category_id: Number(b.childCategoryId),
    book_id: Number(b.bookId),
    bill_type: Number(b.billType || 0),
    refunded: round2((refund && refund.amount) || 0),
    refund_count: Number((refund && refund.count) || 0),
    net: round2(cost - ((refund && refund.amount) || 0)),
  };
}

export async function queryBills(snap, f = {}) {
  const list = await filterBills(snap, f);
  const offset = Number(f.offset || 0);
  const limit = Math.min(Number(f.limit || 50), 200);
  const page = list.slice(offset, offset + limit);
  const refunds = refundSummary(snap);
  const bills = [];
  for (const b of page) bills.push(await compactBill(b, refunds));
  return { count: list.length, offset, limit, total: round2(list.reduce((s, b) => s + Number(b.cost), 0)), bills };
}

function groupAdd(map, key, name, bill) {
  const cur = map.get(key) || { key, name, amount: 0, count: 0 };
  cur.amount = round2(cur.amount + Number(bill.cost));
  cur.count += 1;
  map.set(key, cur);
}

export async function statsView(snap, f = {}) {
  let list = await filterBills(snap, f);
  if (f.type === "income") list = list.filter(isIncomeBill);
  else if (f.type !== "all") list = list.filter((b) => !isIncomeBill(b));
  const by = f.by || "category";
  const groups = new Map();
  for (const b of list) {
    if (by === "day") groupAdd(groups, fmtDate(b.time), fmtDate(b.time), b);
    else if (by === "month") { const m = fmtDate(b.time).slice(0, 7); groupAdd(groups, m, m, b); }
    else if (by === "tag") {
      for (const id of billTags(b)) {
        const names = await tagNames([id]);
        groupAdd(groups, String(id), names[0] || String(id), b);
      }
    } else if (by === "sub_category") {
      const { parentName, childName } = await categoryInfo(b.parentCategoryId, b.childCategoryId);
      const name = childName ? `${parentName}-${childName}` : parentName;
      groupAdd(groups, `${b.parentCategoryId}-${b.childCategoryId}`, name, b);
    } else {
      const { parentName } = await categoryInfo(b.parentCategoryId, b.childCategoryId);
      groupAdd(groups, String(b.parentCategoryId), parentName, b);
    }
  }
  const total = round2([...groups.values()].reduce((s, g) => s + g.amount, 0));
  const out = [...groups.values()]
    .map((g) => ({ ...g, share: total ? round2((g.amount / total) * 100) : 0 }))
    .sort((a, b) => b.amount - a.amount);
  return { by, count: list.length, total, groups: out };
}

export async function overviewView(snap, f = {}) {
  if (f.from || f.to) {
    throw new ValidationError("overview 只支持 month（yyyy-MM）；按日期区间请用 stats 或 query_bills");
  }
  const month = f.month || currentMonth();
  const [ms, me] = monthRange(month);
  const today = fmtDate(Date.now());
  const inScopeBills = (snap.Bill || []).filter((b) => inScope(b, false));
  const sum = (arr, kind) => round2(arr.filter((b) => (isIncomeBill(b) ? "income" : "expense") === kind)
    .reduce((s, b) => s + Number(b.cost), 0));
  const monthBills = inScopeBills.filter((b) => Number(b.time) >= ms && Number(b.time) <= me);
  const todayBills = inScopeBills.filter((b) => fmtDate(b.time) === today);
  const expense = sum(monthBills, "expense");
  const income = sum(monthBills, "income");
  const budgets = (snap.Budget || []).filter((x) => Number(x.year) === Number(month.slice(0, 4))
    && Number(x.month) === Number(month.slice(5, 7)));
  const totalBudget = round2(budgets.reduce((s, x) => s + Number(x.num || 0), 0));
  return {
    today: { date: today, expense: sum(todayBills, "expense"), income: sum(todayBills, "income") },
    month: { month, expense, income, balance: round2(income - expense) },
    budget: budgets.length ? { total: totalBudget, used: expense, remaining: round2(totalBudget - expense), items: budgets.map((b) => ({ name: b.budgetName || "月预算", num: round2(b.num || 0) })) } : null,
  };
}

export async function accountsView(snap) {
  const t = await tax();
  const funds = [];
  const credit = [];
  const debt = [];
  const transferableTypes = new Set([1, 2, 3]);
  for (const a of t.assetList) {
    const obj = {
      name: a.assetName,
      balance: round2(a.assetNumber || 0),
      type: Number(a.assetType),
      group: a.groupName || "",
      quota: round2(a.totalQuota || 0),
      transferable: transferableTypes.has(Number(a.assetType)),
    };
    if (a.groupName === "报销" || Number(a.assetType) === 9) continue;
    if (Number(a.assetType) === 1 || Number(a.assetType) === 3) {
      obj.available = round2((a.totalQuota || 0) + (a.assetNumber || 0));
      obj.statement_day = a.outAccountDate;
      obj.repayment_day = a.inAccountDate;
      funds.push(obj);
    } else if (Number(a.assetType) === 2) {
      obj.available = round2((a.totalQuota || 0) + (a.assetNumber || 0));
      obj.statement_day = a.outAccountDate;
      obj.repayment_day = a.inAccountDate;
      credit.push(obj);
    } else {
      debt.push(obj);
    }
  }
  const reimbBills = (snap.Bill || []).filter((b) => b.reimbursement && !b.reimbursementEnd);
  const reimbursement = [{
    name: "公司报销",
    balance: round2(reimbBills.reduce((s, b) => s + Number(b.cost || 0), 0)),
    count: reimbBills.length,
    group: "报销",
  }];
  const stocks = (snap.StockAsset || []).filter((s) => !s.hide);
  const costBasis = round2(stocks.reduce((s, x) => s + Number(x.primeCost || 0) * Number(x.primeNum || 0), 0));
  const holdings = stocks.map((s) => ({
    name: s.name,
    code: s.code || "",
    group: s.groupName || "",
    num: Number(s.primeNum || 0),
    cost_basis: round2(Number(s.primeCost || 0) * Number(s.primeNum || 0)),
    transferable: false,
  }));
  return {
    funds,
    credit,
    debt,
    reimbursement,
    investments: {
      count: stocks.length,
      cost_basis: costBasis,
      valuation: "cost",
      note: "云端接口无现价/市值，只有成本口径；投资账户不支持 transfer_add",
      holdings,
    },
  };
}

/** 退款明细（report type=refunds）。 */
export function refundsView(snap, f = {}) {
  const bills = new Map((snap.Bill || []).map((b) => [Number(b.billId), b]));
  const items = (snap.Refund || [])
    .map((r) => {
      const infos = (() => {
        try {
          const raw = typeof r.refundInfos === "string" ? JSON.parse(r.refundInfos) : r.refundInfos;
          return Array.isArray(raw) ? raw : [];
        } catch {
          return [];
        }
      })();
      const first = infos.length ? (typeof infos[0] === "string" ? JSON.parse(infos[0]) : infos[0]) : {};
      const bill = bills.get(Number(r.billId));
      return {
        refund_id: Number(r.refundId),
        bill_id: Number(r.billId),
        amount: round2(r.refundNum),
        time: first.time ? fmtDateTime(first.time) : null,
        asset_id: first.assetId !== undefined ? Number(first.assetId) : null,
        remark: first.remark || "",
        bill_time: bill ? fmtDateTime(bill.time) : null,
        bill_cost: bill ? round2(bill.cost) : null,
        bill_remark: bill ? bill.remark || "" : "",
      };
    })
    .sort((a, b) => String(b.time || "").localeCompare(String(a.time || "")));
  const month = f.month;
  const filtered = month ? items.filter((x) => x.time && x.time.startsWith(month)) : items;
  return {
    count: filtered.length,
    total: round2(filtered.reduce((s, x) => s + x.amount, 0)),
    items: filtered,
  };
}

export async function flowView(snap, f = {}) {
  const acc = await resolveAccount(f.account);
  let start;
  let end;
  if (f.month) [start, end] = monthRange(f.month);
  else {
    if (f.from) start = dateStartMs(f.from);
    if (f.to) end = dateEndMs(f.to);
  }
  let events = (snap.AssetHistory || []).filter((e) => Number(e.assetId) === acc.id);
  if (start !== undefined) events = events.filter((e) => Number(e.time) >= start);
  if (end !== undefined) events = events.filter((e) => Number(e.time) <= end);
  events.sort((a, b) => Number(a.time) - Number(b.time));
  const limit = Math.min(Number(f.limit || 200), 500);
  const list = events.slice(-limit).map((e) => ({
    time: fmtDateTime(e.time),
    change: round2(e.changeNum),
    balance_after: round2(e.currentNum),
    note: e.changeContent || "",
  }));
  return { account: acc.name, count: list.length, events: list };
}

export async function budgetView(snap, f = {}) {
  const month = f.month || currentMonth();
  const [ms, me] = monthRange(month);
  const items = (snap.Budget || []).filter((x) => Number(x.year) === Number(month.slice(0, 4))
    && Number(x.month) === Number(month.slice(5, 7))).map((b) => ({ id: b.budgetId, name: b.budgetName || "月预算", num: round2(b.num || 0) }));
  const used = round2((snap.Bill || []).filter((b) => inScope(b, false) && !isIncomeBill(b)
    && Number(b.time) >= ms && Number(b.time) <= me).reduce((s, b) => s + Number(b.cost), 0));
  const total = round2(items.reduce((s, x) => s + x.num, 0));
  return { month, items, total, used, remaining: round2(total - used) };
}
