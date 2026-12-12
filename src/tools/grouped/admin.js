import { z } from "zod";
import { CONFIG } from "../../config.js";
import { invalidate, snapshot } from "../../cache.js";
import { invalidateTaxonomy, refresh } from "../../taxonomy.js";
import { assetAdjust, deleteRefundById, deleteTransferById, refundBill } from "../../write.js";
import * as client from "../../client.js";
import { accountsView } from "../../view.js";
import { wrap } from "../wrap.js";

const ENTITY = {
  asset: { domain: "asset", cap: "Asset", pk: "assetId" },
  account_book: { domain: "accountBook", cap: "AccountBook", pk: "accountBookId" },
  tag: { domain: "tag", cap: "Tag", pk: "tagId" },
  parent_category: { domain: "parentCategory", cap: "ParentCategory", pk: "categoryId" },
  child_category: { domain: "childCategory", cap: "ChildCategory", pk: "categoryId" },
  lend: { domain: "lend", cap: "Lend", pk: "lendId" },
  reimbursement: { domain: "reimbursement", cap: "Reimbursement", pk: "reimbursementId" },
  bill_file: { domain: "billFile", cap: "BillFile", pk: "fileId" },
  bill_import: { domain: "billImport", cap: "BillImport", pk: "importId" },
  asset_history: { domain: "assetHistory", cap: "AssetHistory", pk: "assetHistoryId" },
};

/** 各实体的必填字段；未列出的类型按透传处理，不做必填校验。 */
const ENTITY_FIELDS = {
  asset: { required: ["assetName", "assetType", "assetNumber"] },
  account_book: { required: ["bookName"] },
  tag: { required: ["tagName"] },
  parent_category: { required: ["categoryName"] },
  child_category: { required: ["categoryName", "parentCategoryId"] },
  asset_history: { required: ["assetId", "changeNum", "time"] },
};

/** payment 动作的 params 字段。 */
const PARAMS = {
  refund: { required: ["bill_id", "amount"], optional: ["to_account", "time", "remark"] },
  refund_delete: { required: ["refund_id"] },
  transfer_delete: { required: ["transfer_id"] },
  asset_adjust: { required: ["account"], oneOf: [["amount"], ["delta"]] },
};

const ENTITY_DOC = Object.entries(ENTITY_FIELDS)
  .map(([type, spec]) => `${type}: ${spec.required.join(",")}`)
  .join("；");
const PARAMS_DOC = Object.entries(PARAMS)
  .map(([action, spec]) => {
    const req = spec.required.join(",");
    const one = spec.oneOf ? spec.oneOf.map((g) => g.join("|")).join(" 或 ") : "";
    return `${action}: ${req}${one ? ` + (${one})` : ""}`;
  })
  .join("；");

function empty(v) {
  return v === undefined || v === null || v === "";
}

function assertEntityFields(type, entity) {
  const spec = ENTITY_FIELDS[type];
  if (!spec) return;
  const missing = spec.required.filter((k) => empty(entity[k]));
  if (missing.length) {
    throw new Error(`${type} 缺少 ${missing.join(", ")}；必填字段：${spec.required.join(" + ")}`);
  }
}

function assertParamsFields(action, params) {
  const spec = PARAMS[action];
  if (!spec) return;
  const p = params && typeof params === "object" ? params : {};
  const missing = spec.required.filter((k) => empty(p[k]));
  if (missing.length) throw new Error(`${action} 缺少 params.${missing.join(", params.")}；必填：params.${spec.required.join(", params.")}`);
  if (spec.oneOf && spec.oneOf.every((group) => group.every((k) => empty(p[k])))) {
    throw new Error(`${action} 需要 ${spec.oneOf.map((g) => "params." + g.join("/params.")).join(" 或 ")} 之一`);
  }
}

export function registerAdminTools(server) {
  server.registerTool("admin", {
    description:
      "低频管理。domain=payment(refund/refund_delete/transfer_delete/asset_adjust)|" +
      "entity(资产/账本/标签/分类/借贷/报销/附件记录/导入记录/资产变动 save/delete)|" +
      "system(refresh_cache/token_status/sync_start/sync_end/parse_bill_text/schema)。" +
      `entity 必填字段：${ENTITY_DOC}（其余类型透传，不校验必填）。` +
      `payment.params：${PARAMS_DOC}。` +
      "字段不确定时先调 admin domain=system action=schema 取契约。",
    inputSchema: {
      domain: z.enum(["payment", "entity", "system"]),
      action: z.string().describe("payment: refund|refund_delete|transfer_delete|asset_adjust；entity: save|delete；system: refresh_cache|token_status|sync_start|sync_end|parse_bill_text|schema"),
      type: z.string().optional().describe("entity 类型：asset/account_book/tag/parent_category/child_category/lend/reimbursement/bill_file/bill_import/asset_history"),
      entity: z.record(z.any()).optional().describe(`实体字段，随 type 变化（必填：${ENTITY_DOC}）`),
      book_id: z.number().optional().describe("account_members 等按账本查询时使用"),
      section_id: z.string().optional(),
      text: z.string().optional().describe("parse_bill_text 的文本"),
      confirm: z.boolean().optional().describe("删除类操作必须 true"),
      params: z.record(z.any()).optional().describe(`动作参数：${PARAMS_DOC}`),
    },
  }, wrap(async (a) => {
    if (a.domain === "payment") {
      assertParamsFields(a.action, a.params);
      if (a.action === "refund") return refundBill({ ...(a.params || {}), confirm: a.confirm });
      if (a.action === "refund_delete") return deleteRefundById({ ...(a.params || {}), confirm: a.confirm });
      if (a.action === "transfer_delete") return deleteTransferById({ ...(a.params || {}), confirm: a.confirm });
      if (a.action === "asset_adjust") {
        const res = await assetAdjust(a.params || {});
        invalidate();
        invalidateTaxonomy();
        return res;
      }
      throw new Error(`未知 payment action: ${a.action}`);
    }
    if (a.domain === "entity") {
      const ep = ENTITY[a.type];
      if (!ep) throw new Error(`未知 entity type: ${a.type}；可选：${Object.keys(ENTITY).join(", ")}`);
      const e = { ...(a.entity || {}) };
      e.userId = e.userId === undefined ? Number(CONFIG.userId) : e.userId;
      if (a.action === "save") {
        assertEntityFields(a.type, e);
        e.updateTime = e.updateTime === undefined ? Date.now() : e.updateTime;
        const r = await client.saveEntity(ep.domain, `addOrUpdate${ep.cap}`, e);
        invalidate();
        invalidateTaxonomy();
        return { saved: true, type: a.type, result: r };
      }
      if (a.action === "delete") {
        if (a.confirm !== true) throw new Error("删除实体需要 confirm:true");
        if (e[ep.pk] === undefined) throw new Error(`entity.${ep.pk} 必填`);
        const r = await client.saveEntity(ep.domain, `delete${ep.cap}`, e);
        invalidate();
        invalidateTaxonomy();
        return { deleted: true, type: a.type, result: r };
      }
      throw new Error(`未知 entity action: ${a.action}`);
    }
    if (a.domain === "system") {
      if (a.action === "schema") {
        return {
          entity: ENTITY_FIELDS,
          entity_types: Object.keys(ENTITY),
          passthrough_types: Object.keys(ENTITY).filter((t) => !ENTITY_FIELDS[t]),
          params: PARAMS,
          bill_id_range: [100_000_000, 2_147_483_646],
          time_range: { month: "yyyy-MM", from_to: "yyyy-MM-dd（闭区间，month 优先）" },
        };
      }
      if (a.action === "refresh_cache") {
        invalidate();
        invalidateTaxonomy();
        await snapshot({ full: true });
        const t = await refresh({ force: true });
        return { refreshed: true, full: true, at: t.at };
      }
      if (a.action === "token_status") return { logged_in: Boolean(CONFIG.token), token_set: Boolean(CONFIG.token), user_id: CONFIG.userId, base_url: "https://yimubill.com/api" };
      if (a.action === "sync_start") return client.syncStart();
      if (a.action === "sync_end") return client.syncEnd(a.params && a.params.sessionId);
      if (a.action === "parse_bill_text") {
        if (!a.text) throw new Error("text 必填");
        return client.parseBillText(a.text);
      }
      if (a.action === "accounts") return accountsView(await snapshot());
      throw new Error(`未知 system action: ${a.action}`);
    }
    throw new Error(`未知 domain: ${a.domain}`);
  }));
}
