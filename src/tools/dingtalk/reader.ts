import { Type } from "typebox";
import type { DingtalkGateway } from "../../dingtalk/client.js";
import type { MemorySource } from "../../memory/store.js";
import { toolResult } from "../result.js";

export const id = Type.String({ minLength: 1, maxLength: 200, pattern: "^[A-Za-z0-9_-]+$" });
export type Gateway = Pick<DingtalkGateway, "requestApi" | "resolveOperatorId">;

export function segment(value: string) {
  if (!value.trim() || value === "." || value === ".." || /[\/\\\u0000-\u001f]/.test(value)) {
    throw new Error("钉钉资源路径参数无效");
  }
  return encodeURIComponent(value);
}

export function createReader(gateway: Gateway, source: () => MemorySource) {
  return async (path: string, data: Record<string, unknown> = {}, method = "GET", query: Record<string, string> = {}) => {
    const current = source();
    if (current.platform !== "dingtalk" || !current.senderOpenId) throw new Error("缺少钉钉发起人身份");
    const operatorId = await gateway.resolveOperatorId(current.senderOpenId);
    const result = await gateway.requestApi(path, data, method, { ...query, operatorId });
    if (JSON.stringify(result).length > 64_000) {
      throw new Error("读取结果过大，请缩小读取范围或分页大小");
    }
    return toolResult(result);
  };
}
