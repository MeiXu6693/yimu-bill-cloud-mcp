// 语义写入层：名称解析 → 完整 payload → 校验 → 云端写入 → 余额校正 → 回读。
import { CONFIG } from "./config.js";
import { deleteBill, saveBill, saveBills, saveEntity } from "./client.js";
import { invalidate, snapshot, waitFor } from "./cache.js";
import { assertBill, assertRefund, assertTransfer, round2, ValidationError } from "./validate.js";
import { aggregate, applyEffects, billEffect, negate, refundEffects, transferEffects } from "./balance.js";
import {
  categoryInfo,
  invalidateTaxonomy,
  resolveAccount,
  resolveBook,
  resolveCategory,
  resolveTag,
  tax,
} from "./taxonomy.js";

const TZ_MS = 8 * 3600 * 1000;

export function nextId() {
  return Math.floor(1e8 + Math.random() * (2147483647 - 1e8));
}

export function parseTime(v, fallbackMs = Date.now()) {
  if (v === undefined || v === null || v === "") return fallbackMs;
  if (typeof v === "number") return v > 1e12 ? v : Math.round(v * 1000);
  const s = String(v).trim();
  if (/^\d{13}$/.test(s)) return Number(s);
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?$/);
  if (m) {
    const [, y, mo, d, h = "0", mi = "0"] = m;
    return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi)) - TZ_MS;
  }
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new ValidationError(`时间格式无效：${s}`);
  return t;
}

export async function resolveTags(tags) {
  if (tags === undefined || tags === null || tags === "") return [];
  const arr = Array.isArray(tags) ? tags : String(tags).split(/[,，;；]/).map((x) => x.trim()).filter(Boolean);
  const out = [];
  for (const t of arr) {
    const tag = await resolveTag(t);
    if (tag) out.push(tag.id);
  }
  return out;
}

export async function buildBill(item) {
  if (!item || typeof item !== "object") throw new ValidationError("账单对象无效");
  const acc = await resolveAccount(item.account);
  let categoryInput = item.category;
  if (item.sub_category && String(item.category).indexOf("-") < 0) categoryInput = `${item.category}-${item.sub_category}`;
  const cat = await resolveCategory(categoryInput);
  const book = await resolveBook(item.book);
  const tags = await resolveTags(item.tags);
  const timeMs = parseTime(item.time, Date.now());
  const nowMs = Date.now();
  const cost = round2(item.amount);
  const discount = round2(item.discount || 0);
  if (!(cost > 0)) throw new ValidationError("amount 必须 > 0");
  if (discount < 0) throw new ValidationError("discount 不能为负");
  const info = await categoryInfo(cat.parentCategoryId, cat.childCategoryId);
  const bill = {
    userId: Number(CONFIG.userId),
    bookId: book.id,
    billId: item.bill_id ? Number(item.bill_id) : nextId(),
    assetId: Number(acc.id),
    parentCategoryId: cat.parentCategoryId,
    childCategoryId: cat.childCategoryId,
    cost,
    discountNumber: discount,
    time: timeMs,
    recordTime: nowMs,
    inAssetTime: 0,
    billType: 1,
    updateTime: nowMs,
    tags: JSON.stringify(tags),
    remark: String(item.remark || "").slice(0, 80),
    billShareInfo: JSON.stringify({ assetName: acc.name, parentCategoryName: info.parentName, childCategoryName: info.childName }),
    notIntoTotal: Boolean(item.not_into_total),
    notIntoBudget: Boolean(item.not_into_budget),
    reimbursement: Boolean(item.reimbursement),
    reimbursementEnd: false,
    fromUserId: 0,
    currencyInfo: item.currency ? JSON.stringify(item.currency) : null,
    currencyAssetNumber: round2(item.currency_asset_number || 0),
    currencyDiscountNumber: round2(item.currency_discount_number || 0),
    poiAddress: item.poi_address || null,
    totalAddress: item.total_address || null,
  };
  assertBill(bill);
  return bill;
}

async function softConfirm(predicate, timeoutMs = 12000) {
  try {
    await waitFor(predicate, { timeoutMs, intervalMs: 1000 });
    return true;
  } catch {
    return false;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ASSET_TYPE_LABEL = {
  1: "资金",
  2: "信用卡",
  3: "充值",
  4: "投资理财",
  5: "二手货物",
  6: "借出",
  7: "借入",
  8: "贷款",
  9: "报销",
  10: "房贷",
  11: "理财",
};
const TRANSFERABLE_TYPES = new Set([1, 2, 3]);

/** 账户类型不支持转账时给出可执行提示；纯「找不到」返回空串。 */
async function transferAccountHint(name) {
  const key = String(name ?? "").trim();
  const snap = await snapshot();
  const holding = (snap.StockAsset || []).find((s) => s.name === key);
  if (holding) {
    return `「${key}」是投资账户（${holding.groupName || "基金/理财"}），不支持作为转账账户；可用账户见 accounts.funds / accounts.credit`;
  }
  const t = await tax();
  const asset = [...t.assets.values()].find((a) => a.name === key);
  if (asset) {
    return `「${key}」是${ASSET_TYPE_LABEL[asset.type] || "该类型"}账户（assetType=${asset.type}），不支持转账；仅支持资金 / 信用卡 / 充值类`;
  }
  return "";
}

async function resolveTransferAccount(input) {
  try {
    return await resolveAccount(input);
  } catch (error) {
    const hint = await transferAccountHint(input);
    if (hint) throw new ValidationError(hint);
    throw error;
  }
}

/**
 * 轮询确认一批 billId 是否已在云端快照里出现。
 * 返回「已确认存在」的 billId 集合（超时则返回最后一次快照的结果）。
 */
async function confirmBillsInCloud(billIds, { timeoutMs = CONFIG.writeVerifyMs } = {}) {
  const ids = new Set(billIds.map(Number));
  const deadline = Date.now() + timeoutMs;
  const delays = [300, 700, 1500, 3000];
  let attempt = 0;
  let present = new Set();
  for (;;) {
    const snap = await snapshot({ force: true });
    present = new Set((snap.Bill || []).map((b) => Number(b.billId)));
    if ([...ids].every((id) => present.has(id))) return present;
    if (Date.now() >= deadline) return present;
    await sleep(delays[Math.min(attempt, delays.length - 1)]);
    attempt += 1;
  }
}

/**
 * 逐条创建账单：逐条校验 → 分批写入 → 回读确认 → 缺失重试 → 只按确认项校正余额。
 * 返回逐条结果，绝不把「没落库」当成功。
 */
export async function createBills(items, { verify = true } = {}) {
  if (!Array.isArray(items) || !items.length) throw new ValidationError("bills 不能为空");
  const snap = await snapshot();
  const existing = new Set((snap.Bill || []).map((b) => Number(b.billId)));

  const results = new Array(items.length);
  const skipped = [];
  const pending = []; // { index, bill }
  const seen = new Set();

  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const explicitId = item && item.bill_id !== undefined && item.bill_id !== null ? Number(item.bill_id) : null;
    if (explicitId !== null && seen.has(explicitId)) {
      results[index] = { index, bill_id: explicitId, status: "invalid", reason: "同一批里 bill_id 重复" };
      continue;
    }
    if (explicitId !== null) seen.add(explicitId);
    if (explicitId !== null && existing.has(explicitId)) {
      skipped.push(explicitId);
      results[index] = { index, bill_id: explicitId, status: "existing", reason: "云端已有该 bill_id，按幂等跳过" };
      continue;
    }
    try {
      const bill = await buildBill(item);
      while (existing.has(bill.billId)) bill.billId = nextId();
      existing.add(bill.billId);
      pending.push({ index, bill });
    } catch (error) {
      results[index] = {
        index,
        bill_id: explicitId,
        status: "invalid",
        reason: String((error && error.message) || error),
      };
    }
  }

  const confirmed = [];
  const rejected = [];
  for (let start = 0; start < pending.length; start += CONFIG.writeChunk) {
    const chunk = pending.slice(start, start + CONFIG.writeChunk);
    await saveBills(chunk.map((x) => x.bill));

    const present = await confirmBillsInCloud(chunk.map((x) => x.bill.billId));
    const missing = chunk.filter((x) => !present.has(Number(x.bill.billId)));
    const retry = [];
    for (const x of missing) {
      try {
        await saveBill(x.bill);
        retry.push(x);
      } catch (error) {
        rejected.push({ ...x, reason: `单条重试失败：${String((error && error.message) || error)}` });
      }
    }
    if (retry.length) {
      const presentAfterRetry = await confirmBillsInCloud(
        retry.map((x) => x.bill.billId),
        { timeoutMs: Math.max(3000, Math.round(CONFIG.writeVerifyMs / 2)) },
      );
      for (const x of retry) {
        if (presentAfterRetry.has(Number(x.bill.billId))) confirmed.push(x);
        else {
          rejected.push({
            ...x,
            reason: `云端未在 ${Math.round(CONFIG.writeVerifyMs / 1000)} 秒内确认落库（可能被服务端拒绝或批量限制）`,
          });
        }
      }
    }
    for (const x of chunk) {
      if (present.has(Number(x.bill.billId))) confirmed.push(x);
    }
  }

  invalidate();
  invalidateTaxonomy();

  // 余额只按确认落库的账单校正，避免「账单没进去、余额先扣」。
  const confirmedBills = confirmed.map((x) => x.bill);
  const effects = aggregate(confirmedBills.map(billEffect));
  const assets_after = confirmedBills.length ? await applyEffects(effects, { verify }) : {};

  for (const x of confirmed) {
    results[x.index] = {
      index: x.index,
      bill_id: Number(x.bill.billId),
      status: "created",
    };
  }
  for (const x of rejected) {
    results[x.index] = {
      index: x.index,
      bill_id: Number(x.bill.billId),
      status: "rejected",
      reason: x.reason,
    };
  }

  const created = confirmed.map((x) => ({
    bill_id: Number(x.bill.billId),
    time: x.bill.time,
    cost: x.bill.cost,
    discount: x.bill.discountNumber,
  }));
  const errors = rejected.map((x) => ({ bill_id: Number(x.bill.billId), reason: x.reason }));
  for (const r of results) {
    if (r && r.status === "invalid") errors.push({ bill_id: r.bill_id, reason: r.reason });
  }
  const invalidCount = results.filter((r) => r && r.status === "invalid").length;

  return {
    results: results.filter(Boolean),
    summary: {
      requested: items.length,
      created: created.length,
      existing: skipped.length,
      invalid: invalidCount,
      rejected: rejected.length,
    },
    created,
    skipped_existing: skipped,
    errors,
    complete: rejected.length === 0 && invalidCount === 0,
    verified: rejected.length === 0,
    assets_after,
  };
}

async function findBill(billId) {
  const id = Number(billId);
  let snap = await snapshot();
  let bill = (snap.Bill || []).find((b) => Number(b.billId) === id);
  if (!bill) {
    snap = await snapshot({ force: true });
    bill = (snap.Bill || []).find((b) => Number(b.billId) === id);
  }
  if (!bill) throw new Error(`账单 ${billId} 不存在（云端快照里没有）`);
  return bill;
}

export async function updateBill(params = {}) {
  if (!params.bill_id) throw new ValidationError("缺少 bill_id");
  const old = await findBill(params.bill_id);
  const next = { ...old };
  const changed = [];
  const set = (k, v) => { next[k] = v; changed.push(k); };
  if (params.amount !== undefined) { set("cost", round2(params.amount)); if (!(next.cost > 0)) throw new ValidationError("amount 必须 > 0"); }
  if (params.discount !== undefined) set("discountNumber", round2(params.discount));
  if (params.account !== undefined) {
    const acc = await resolveAccount(params.account);
    set("assetId", Number(acc.id));
  }
  if (params.category !== undefined || params.sub_category !== undefined) {
    let input = params.category;
    if (input === undefined) {
      const { parentName } = await categoryInfo(old.parentCategoryId, old.childCategoryId);
      input = params.sub_category ? `${parentName}-${params.sub_category}` : parentName;
    } else if (params.sub_category && String(input).indexOf("-") < 0) {
      input = `${input}-${params.sub_category}`;
    }
    const cat = await resolveCategory(input);
    set("parentCategoryId", cat.parentCategoryId);
    set("childCategoryId", cat.childCategoryId);
  }
  if (params.time !== undefined) set("time", parseTime(params.time, old.time));
  if (params.remark !== undefined) set("remark", String(params.remark).slice(0, 80));
  if (params.clear_tags) set("tags", JSON.stringify([]));
  else if (params.tags !== undefined) set("tags", JSON.stringify(await resolveTags(params.tags)));
  if (params.not_into_total !== undefined) set("notIntoTotal", Boolean(params.not_into_total));
  if (params.not_into_budget !== undefined) set("notIntoBudget", Boolean(params.not_into_budget));
  if (params.reimbursement !== undefined) set("reimbursement", Boolean(params.reimbursement));
  next.updateTime = Date.now();
  next.recordTime = old.recordTime || Date.now();
  next.inAssetTime = 0;
  const acc = await resolveAccount(next.assetId);
  const info = await categoryInfo(next.parentCategoryId, next.childCategoryId);
  next.billShareInfo = JSON.stringify({ assetName: acc.name, parentCategoryName: info.parentName, childCategoryName: info.childName });
  assertBill(next);
  const effects = aggregate([billEffect(next), negate(billEffect(old))]);
  await saveBill(next);
  invalidate();
  invalidateTaxonomy();
  const verified = await softConfirm((s) => (s.Bill || []).some((b) => Number(b.billId) === Number(next.billId) && Number(b.updateTime) >= Number(next.updateTime) - 1000));
  const assets_after = await applyEffects(effects, { verify: true });
  return { bill_id: Number(next.billId), changed, assets_after, verified };
}

export async function deleteBillById(params = {}) {
  if (!params.bill_id) throw new ValidationError("缺少 bill_id");
  if (params.confirm !== true) throw new ValidationError("删除账单需要 confirm:true");
  const old = await findBill(params.bill_id);
  const effects = negate(billEffect(old));
  await deleteBill(old.billId);
  invalidate();
  invalidateTaxonomy();
  const verified = await softConfirm((s) => !(s.Bill || []).some((b) => Number(b.billId) === Number(old.billId)));
  const assets_after = await applyEffects(effects, { verify: true });
  return { deleted: true, bill_id: Number(old.billId), assets_after, verified };
}

export async function addTransfer(item = {}) {
  const from = await resolveTransferAccount(item.from);
  const to = await resolveTransferAccount(item.to);
  for (const acc of [from, to]) {
    if (!TRANSFERABLE_TYPES.has(Number(acc.type))) {
      throw new ValidationError(
        `「${acc.name}」是${ASSET_TYPE_LABEL[Number(acc.type)] || "该类型"}账户（assetType=${acc.type}），不支持转账；仅支持资金 / 信用卡 / 充值类`,
      );
    }
  }
  if (Number(from.id) === Number(to.id)) throw new ValidationError("转出/转入账户不能相同");
  const amount = round2(item.amount);
  if (!(amount > 0)) throw new ValidationError("amount 必须 > 0");
  const discount = round2(item.discount || 0);
  const fee = round2(item.fee || 0);
  if (discount < 0) throw new ValidationError("discount 不能为负");
  const toAmount = round2(item.to_amount !== undefined ? item.to_amount : amount + discount);
  const timeMs = parseTime(item.time, Date.now());
  const nowMs = Date.now();
  let discountBill = null;
  if (discount > 0) {
    discountBill = await buildBill({
      account: from.name,
      category: "收入-其他",
      amount: discount,
      time: item.time,
      remark: `${from.name} 转账优惠`,
      book: item.book,
    });
  }
  const transfer = {
    transferId: nextId(),
    userId: Number(CONFIG.userId),
    cost: toAmount,
    toCost: toAmount,
    serviceCharge: round2(fee - discount),
    fromAssetId: Number(from.id),
    toAssetId: Number(to.id),
    time: timeMs,
    updateTime: nowMs,
    remark: String(item.remark || "").slice(0, 80),
    billId: discountBill ? discountBill.billId : -1,
  };
  assertTransfer(transfer);
  if (discountBill) await saveBill(discountBill);
  try {
    await saveEntity("transfer", "addOrUpdateTransfer", transfer);
  } catch (e) {
    if (discountBill) { try { await deleteBill(discountBill.billId); } catch { /* ignore */ } }
    throw e;
  }
  invalidate();
  invalidateTaxonomy();
  const verified = await softConfirm((s) => (s.Transfer || []).some((t) => Number(t.transferId) === transfer.transferId));
  const effects = aggregate([transferEffects(transfer), discountBill ? billEffect(discountBill) : new Map()]);
  const assets_after = await applyEffects(effects, { verify: true });
  return {
    transfer_id: transfer.transferId,
    from: from.name,
    to: to.name,
    amount,
    to_amount: toAmount,
    discount,
    discount_bill_id: discountBill ? discountBill.billId : -1,
    assets_after,
    verified,
  };
}

export async function refundBill(item = {}) {
  if (item.confirm !== true) throw new ValidationError("退款需要 confirm:true");
  const bill = await findBill(item.bill_id);
  let account;
  if (item.to_account) account = await resolveAccount(item.to_account);
  else account = await resolveAccount(bill.assetId);
  const amount = round2(item.amount);
  if (!(amount > 0)) throw new ValidationError("amount 必须 > 0");
  const timeMs = parseTime(item.time, Date.now());
  const refund = {
    refundId: nextId(),
    userId: Number(CONFIG.userId),
    billId: Number(bill.billId),
    refundNum: amount,
    refundInfos: JSON.stringify([{
      assetId: Number(account.id),
      assetNum: amount,
      costNum: amount,
      number: amount,
      inTime: timeMs,
      time: timeMs,
      notReduceInstalment: true,
      relatedBillId: 0,
      remark: String(item.remark || "").slice(0, 80),
      restoreCostNum: 0,
      restoreNum: 0,
      currentNumber: round2(Number(account.number || 0) + amount),
    }]),
    updateTime: Date.now(),
  };
  assertRefund(refund);
  await saveEntity("refund", "addOrUpdateRefund", refund);
  invalidate();
  invalidateTaxonomy();
  const verified = await softConfirm((s) => (s.Refund || []).some((r) => Number(r.refundId) === refund.refundId));
  const assets_after = await applyEffects(refundEffects(refund), { verify: true });
  return { refund_id: refund.refundId, bill_id: Number(bill.billId), amount, account: account.name, assets_after, verified };
}

export async function assetAdjust(item = {}) {
  const acc = await resolveAccount(item.account || item.asset_id);
  let target;
  if (item.amount !== undefined) target = round2(item.amount);
  else if (item.delta !== undefined) target = round2(Number(acc.number || 0) + Number(item.delta));
  else throw new ValidationError("asset_adjust 需要 amount 或 delta");
  const before = round2(acc.number || 0);
  const assets_after = await applyEffects(new Map([[acc.id, round2(target - before)]]), { verify: true });
  invalidate();
  invalidateTaxonomy();
  return { account: acc.name, before, after: target, assets_after };
}

export async function deleteTransferById(params = {}) {
  if (params.confirm !== true) throw new ValidationError("删除转账需要 confirm:true");
  if (!params.transfer_id) throw new ValidationError("缺少 transfer_id");
  const snap = await snapshot({ force: true });
  const t = (snap.Transfer || []).find((x) => Number(x.transferId) === Number(params.transfer_id));
  if (!t) throw new Error(`转账 ${params.transfer_id} 不存在`);
  let discountBill = null;
  if (Number(t.billId) > 0) discountBill = (snap.Bill || []).find((b) => Number(b.billId) === Number(t.billId)) || null;
  const effects = aggregate([
    negate(transferEffects(t)),
    discountBill ? negate(billEffect(discountBill)) : new Map(),
  ]);
  await saveEntity("transfer", "deleteTransfer", { transferId: Number(t.transferId), userId: Number(CONFIG.userId) });
  if (discountBill) await deleteBill(discountBill.billId);
  invalidate();
  invalidateTaxonomy();
  const verified = await softConfirm((s) => !(s.Transfer || []).some((x) => Number(x.transferId) === Number(t.transferId))
    && (!discountBill || !(s.Bill || []).some((b) => Number(b.billId) === Number(discountBill.billId))));
  const assets_after = await applyEffects(effects, { verify: true });
  return { deleted: true, transfer_id: Number(t.transferId), discount_bill_id: discountBill ? Number(discountBill.billId) : -1, assets_after, verified };
}

export async function deleteRefundById(params = {}) {
  if (params.confirm !== true) throw new ValidationError("删除退款需要 confirm:true");
  if (!params.refund_id) throw new ValidationError("缺少 refund_id");
  const snap = await snapshot({ force: true });
  const r = (snap.Refund || []).find((x) => Number(x.refundId) === Number(params.refund_id));
  if (!r) throw new Error(`退款 ${params.refund_id} 不存在`);
  const effects = negate(refundEffects(r));
  await saveEntity("refund", "deleteRefund", { refundId: Number(r.refundId), userId: Number(CONFIG.userId) });
  invalidate();
  invalidateTaxonomy();
  const verified = await softConfirm((s) => !(s.Refund || []).some((x) => Number(x.refundId) === Number(r.refundId)));
  const assets_after = await applyEffects(effects, { verify: true });
  return { deleted: true, refund_id: Number(r.refundId), assets_after, verified };
}
