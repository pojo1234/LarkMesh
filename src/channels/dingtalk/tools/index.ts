/** 按回合权限组合钉钉通讯录、文档、表格和消息工具。 */
import type { MessageSource } from "../../channel.js";
import type { DingtalkGateway } from "../client.js";
import { createDingtalkContentTool } from "./content.js";
import { createDingtalkDirectoryTool } from "./directory.js";
import { createDingtalkImTool } from "./im.js";
import { createDingtalkAiTableTool, createDingtalkSheetsTool } from "./tables.js";

/** 消息发送与只读业务工具按执行场景分开装配。 */
export function createDingtalkTools(gateway: DingtalkGateway, source: () => MessageSource, allowSend: boolean) {
  return [
    createDingtalkDirectoryTool(gateway),
    createDingtalkContentTool(gateway, source),
    createDingtalkSheetsTool(gateway, source),
    createDingtalkAiTableTool(gateway, source),
    ...(allowSend ? [createDingtalkImTool(gateway, source)] : []),
  ];
}
