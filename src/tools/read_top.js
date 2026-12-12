import { z } from "zod";
import { snapshot } from "../cache.js";
import { accountsView, overviewView, queryBills, statsView } from "../view.js";
import { wrap } from "./wrap.js";

export function registerReadTools(server) {
  server.registerTool("overview", {
    description:
      "今日/本月收支、结余、预算摘要（口径：排除不计收支/报销中账单）。" +
      "只支持按 month 汇总；按日期区间请用 stats 或 query_bills。数据来自本地快照（30s TTL，写后自动失效）。",
    inputSchema: {
      month: z.string().optional().describe("yyyy-MM，默认本月"),
      book: z.string().optional(),
      // 显式接收但不支持：传了会明确报错，避免静默返回本月数据。
      from: z.string().optional().describe("不支持；按日期区间请用 stats 或 query_bills"),
      to: z.string().optional().describe("不支持；按日期区间请用 stats 或 query_bills"),
    },
  }, wrap(async (a) => overviewView(await snapshot(), a)));

  server.registerTool("query_bills", {
    description:
      "按日期/账户/分类/类型/标签/关键词/金额筛选账单。month 优先；from/to 为闭区间（含当天 00:00–23:59:59），" +
      "需 yyyy-MM-dd。每条返回 bill_id/time/cost/discount/original/type/account/category/sub_category/remark/" +
      "tags/not_into_total/not_into_budget/reimbursement/asset_id/parent_category_id/child_category_id/book_id/" +
      "refunded（已退金额）/refund_count/net（实付−已退）。数据来自本地快照（30s TTL，写后自动失效）。",
    inputSchema: {
      from: z.string().optional().describe("yyyy-MM-dd（含当天），month 存在时忽略"),
      to: z.string().optional().describe("yyyy-MM-dd（含当天），month 存在时忽略"),
      month: z.string().optional().describe("yyyy-MM，优先于 from/to"),
      account: z.string().optional().describe("账户名称或 assetId"),
      category: z.string().optional().describe("分类名或 ID，支持「一级-二级」"),
      sub_category: z.string().optional(),
      type: z.enum(["expense", "income"]).optional(),
      tag: z.string().optional(),
      keyword: z.string().optional(),
      min_amount: z.number().optional(),
      max_amount: z.number().optional(),
      include_excluded: z.boolean().optional().describe("true=包含不计收支与报销中账单"),
      limit: z.number().optional().describe("默认 50，最大 200"),
      offset: z.number().optional(),
    },
  }, wrap(async (a) => queryBills(await snapshot(), a)));

  server.registerTool("stats", {
    description:
      "统计：按分类/天/月/标签汇总金额、笔数、占比（口径同 overview）。" +
      "month 优先；from/to 为闭区间；type 默认 expense（income/all 可选）。数据来自本地快照（30s TTL，写后自动失效）。",
    inputSchema: {
      by: z.enum(["category", "sub_category", "day", "month", "tag"]).describe("分组维度"),
      type: z.enum(["expense", "income", "all"]).optional().describe("默认 expense"),
      month: z.string().optional().describe("yyyy-MM，优先于 from/to"),
      from: z.string().optional().describe("yyyy-MM-dd（含当天）"),
      to: z.string().optional().describe("yyyy-MM-dd（含当天）"),
      include_excluded: z.boolean().optional(),
    },
  }, wrap(async (a) => statsView(await snapshot(), a)));

  server.registerTool("accounts", {
    description:
      "账户视图：资金/信贷/债务/报销（额度、可用、账单日、还款日，含 transferable 是否可转账）" +
      "+ 投资持仓清单 investments.holdings（成本口径，不支持 transfer_add）。" +
      "写操作后立即可见（缓存会自动失效）。",
    inputSchema: {},
  }, wrap(async () => accountsView(await snapshot())));
}
