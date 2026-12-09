import type { Static, TSchema } from "typebox";
import type { AgentTurnRequest } from "../agent/runtime.js";

/** 工具描述使用 JSON Schema 和文本结果，不绑定任何 Agent SDK。 */
export interface ToolDefinition<T extends TSchema = TSchema, D = unknown> {
  name: string;
  label: string;
  description: string;
  parameters: T;
  execute(toolCallId: string, params: Static<T>): Promise<{
    content: Array<{ type: "text"; text: string }>;
    details: D;
  }>;
}

export const defineTool = <T extends TSchema, D = unknown>(tool: ToolDefinition<T, D>) => tool;

/** 通过 getter 获取最新追问上下文，避免 steer 后工具仍使用首条消息的来源。 */
export type ToolFactory = (current: () => AgentTurnRequest) => ToolDefinition[];
