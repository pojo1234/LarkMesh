import { FeishuFiles } from "../../feishu/resources.js";
import { feishuImTool, type FeishuToolGateway } from "./im.js";
import { feishuBaseTool } from "./base.js";
import { feishuContentTool } from "./content.js";
import { feishuSheetsTool } from "./sheets.js";

/** 为同一个机器人创建工具集合，共享 Workspace 文件边界。 */
export function createFeishuTools(feishu: FeishuToolGateway, workspaceDir = process.cwd()) {
  const files = new FeishuFiles(workspaceDir);
  return [feishuImTool(feishu, files), feishuContentTool(feishu, files), feishuBaseTool(feishu), feishuSheetsTool(feishu)];
}
