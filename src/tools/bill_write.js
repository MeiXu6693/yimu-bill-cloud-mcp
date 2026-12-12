import { z } from "zod";
import { createBills, deleteBillById, updateBill } from "../write.js";
import { wrap } from "./wrap.js";

const BILL_ID_MIN = 100_000_000;
const BILL_ID_MAX = 2_147_483_646;

const billFields = {
  account: z.string().describe("账户名称（资金/信用卡/充值类，或资产 ID）"),
  category: z.string().describe("分类名，支持「一级-二级」或分类 ID"),
  sub_category: z.string().optional().describe("二级分类名（category 只写一级时使用）"),
  amount: z.number().describe("实付金额（优惠后），必须 > 0"),
  discount: z.number().optional().describe("优惠金额，原价 = amount + discount"),
  time: z.string().optional().describe("yyyy-MM-dd HH:mm，默认现在"),
  remark: z.string().optional().describe("备注，最长 80 字"),
  tags: z.array(z.string()).optional().describe("标签名或 ID 列表"),
  not_into_total: z.boolean().optional().describe("不计入收支"),
  not_into_budget: z.boolean().optional().describe("不计入预算"),
  reimbursement: z.boolean().optional().describe("标记为报销中"),
  book: z.string().optional().describe("账本名或 ID，默认第一个账本"),
  currency: z.record(z.any()).optional().describe("外币信息（可选）"),
  bill_id: z
    .number()
    .int()
    .min(BILL_ID_MIN)
    .max(BILL_ID_MAX)
    .optional()
    .describe(`客户端生成，${BILL_ID_MIN}–${BILL_ID_MAX}（2^31-2）的整数；同 ID 重复调用按幂等跳过`),
};

const RESULT_FIELDS = "返回 results（逐条 status=created|existing|invalid|rejected）与 summary；余额只按确认落库的账单校正。";

export function registerBillTools(server) {
  server.registerTool("bill_add", {
    description: `语义记一笔：账户/分类用名称，优惠写 discount；内部构造完整 payload 并自动校正余额。${RESULT_FIELDS}`,
    inputSchema: billFields,
  }, wrap(async (a) => {
    const res = await createBills([a]);
    const item = res.created[0];
    if (!item) {
      if (res.summary.existing) {
        return {
          status: "existing",
          skipped_existing: res.skipped_existing,
          errors: [],
          assets_after: {},
          verified: true,
        };
      }
      // 单条写入失败要显式报错，不能返回一个“看起来成功”的对象。
      const reason = (res.errors[0] && res.errors[0].reason) || "账单未确认落库";
      throw new Error(reason);
    }
    return {
      ...item,
      bill_id: item.bill_id ?? (res.errors[0] && res.errors[0].bill_id),
      status: "created",
      skipped_existing: res.skipped_existing,
      errors: res.errors,
      assets_after: res.assets_after,
      verified: res.verified,
    };
  }));

  server.registerTool("bills_add", {
    description:
      `批量记多笔（≤100）语义账单；同秒同额多笔逐笔创建，不合并。` +
      `bill_id 由客户端生成，范围 ${BILL_ID_MIN}–${BILL_ID_MAX}，重复即幂等。` +
      `每批写入后都会回读确认：缺行会单条重试，仍缺则记 rejected 并给出原因，绝不静默部分成功。` +
      RESULT_FIELDS,
    inputSchema: { bills: z.array(z.object(billFields)).min(1).max(100) },
  }, wrap(async (a) => {
    const res = await createBills(a.bills);
    if (!res.created.length && !res.summary.existing && res.errors.length) {
      throw new Error(`整批未写入：${res.errors[0].reason}`);
    }
    return res;
  }));

  server.registerTool("bill_update", {
    description: "改一笔账单（金额/优惠/账户/分类/时间/备注/标签/非收支），按新旧差额校正余额",
    inputSchema: {
      bill_id: z.number().int().describe("要修改的账单 ID（云端已有）"),
      amount: z.number().optional(),
      discount: z.number().optional(),
      account: z.string().optional(),
      category: z.string().optional(),
      sub_category: z.string().optional(),
      time: z.string().optional(),
      remark: z.string().optional(),
      tags: z.array(z.string()).optional(),
      clear_tags: z.boolean().optional(),
      not_into_total: z.boolean().optional(),
      not_into_budget: z.boolean().optional(),
      reimbursement: z.boolean().optional(),
    },
  }, wrap(async (a) => updateBill(a)));

  server.registerTool("bill_delete", {
    description: "删除账单并反向校正余额（必须 confirm:true）",
    inputSchema: {
      bill_id: z.number().int().describe("要删除的账单 ID"),
      confirm: z.boolean().describe("必须 true"),
    },
  }, wrap(async (a) => deleteBillById(a)));
}
