import type { DingtalkGateway } from "../../dingtalk/client.js";
import type { MemorySource } from "../../memory/store.js";
import { createDingtalkContentTool } from "./content.js";
import { createDingtalkDirectoryTool } from "./directory.js";
import { createDingtalkImTool } from "./im.js";
import { createDingtalkAiTableTool, createDingtalkSheetsTool } from "./tables.js";

export function createDingtalkTools(gateway: DingtalkGateway, source: () => MemorySource, allowSend: boolean) {
  return [
    createDingtalkDirectoryTool(gateway),
    createDingtalkContentTool(gateway, source),
    createDingtalkSheetsTool(gateway, source),
    createDingtalkAiTableTool(gateway, source),
    ...(allowSend ? [createDingtalkImTool(gateway, source)] : []),
  ];
}
