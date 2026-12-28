/** 按回合权限组合钉钉通讯录、文档、表格和消息工具。 */
import type { MessageSource } from "../../channel.js";
import type { DingtalkGateway } from "../client.js";
import { createDingtalkContentTool } from "./content.js";
import { createDingtalkDirectoryTool } from "./directory.js";
import { createDingtalkImTool } from "./im.js";
import { createDingtalkAiTableTool, createDingtalkSheetsTool } from "./tables.js";

/** 消息发送与只读业务工具按执行场景分开装配。 */
export function createDingtalkTools(gateway: DingtalkGateway, source: () => MessageSource, allowSend: boolean) {
  // 同一回合的文档和两类表格共享身份查询结果，权限不足时也只查询一次。
  const operators = new Map<string, Promise<string>>();
  const reader = {
    api: gateway.api,
    resolveOperatorId(staffId: string) {
      const { messageId } = source();
      const key = JSON.stringify([messageId, staffId]);
      const result = operators.get(key) ?? gateway.resolveOperatorId(staffId, messageId);
      operators.set(key, result);
      return result;
    },
  };
  return [
    createDingtalkDirectoryTool(gateway),
    createDingtalkContentTool(reader, source),
    createDingtalkSheetsTool(reader, source),
    createDingtalkAiTableTool(reader, source),
    ...(allowSend ? [createDingtalkImTool(gateway, source)] : []),
  ];
}
