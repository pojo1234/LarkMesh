/** 集中注册飞书机器人支持的通讯、文档及表格工具。 */
import { WorkspaceFiles } from "../../../tools/workspace-files.js";
import { feishuImTool, type FeishuToolGateway } from "./im.js";
import { feishuBaseTool } from "./base.js";
import { feishuContentTool } from "./content.js";
import { feishuSheetsTool } from "./sheets.js";

/** 为同一个机器人创建工具集合，共享 Workspace 文件边界。 */
export function createFeishuTools(feishu: FeishuToolGateway, workspaceDir: string, interactive: boolean, readOnly = false) {
  const files = new WorkspaceFiles(workspaceDir, readOnly);
  return [feishuImTool(feishu, files, interactive), feishuContentTool(feishu, files), feishuBaseTool(feishu), feishuSheetsTool(feishu)];
}
