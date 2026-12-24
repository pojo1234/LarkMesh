/** 共享钉钉文档和表格的身份解析、路径校验与返回大小限制。 */
import type { MessageSource } from "../../channel.js";
import { Type } from "typebox";
import type { DingtalkGateway } from "../client.js";
import { toolResult } from "../../../tools/tool.js";

export const id = Type.String({ minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9_-]+$" });
export type Gateway = Pick<DingtalkGateway, "requestApi" | "resolveOperatorId">;

/** 校验并编码单个资源路径片段。 */
export function segment(value: string) {
  if (!value.trim() || value === "." || value === ".." || /[\/\\\u0000-\u001f]/.test(value)) {
    throw new Error("钉钉资源路径参数无效");
  }
  return encodeURIComponent(value);
}

/** 执行时才读取操作人身份，超大结果要求分页。 */
export function createReader(gateway: Gateway, source: () => MessageSource) {
  return async (path: string, data: Record<string, unknown> = {}, method = "GET", query: Record<string, string> = {}) => {
    const current = source();
    if (current.platform !== "dingtalk" || !current.senderOpenId) throw new Error("缺少钉钉发起人身份");
    const operatorId = await gateway.resolveOperatorId(current.senderOpenId);
    const result = await gateway.requestApi(path, data, method, { ...query, operatorId });
    return toolResult(result, 64_000);
  };
}
