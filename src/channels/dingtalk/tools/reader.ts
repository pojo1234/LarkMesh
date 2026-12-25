/** 共享钉钉文档和表格的身份解析、路径校验与返回大小限制。 */
import type { MessageSource } from "../../channel.js";
import { Type } from "typebox";
import type { DingtalkGateway } from "../client.js";
import { toolResult } from "../../../tools/tool.js";

export const id = Type.String({ minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9_-]+$" });
export type Gateway = Pick<DingtalkGateway, "api" | "resolveOperatorId">;

/** 执行时才读取操作人身份，超大结果要求分页。 */
export function createReader(gateway: Gateway, source: () => MessageSource) {
  return async (query: (api: Gateway["api"], operatorId: string) => Promise<{ toMap(): unknown }>) => {
    const current = source();
    if (current.platform !== "dingtalk" || !current.senderOpenId) throw new Error("缺少钉钉发起人身份");
    const operatorId = await gateway.resolveOperatorId(current.senderOpenId);
    const result = await query(gateway.api, operatorId);
    return toolResult(result.toMap(), 64_000);
  };
}
