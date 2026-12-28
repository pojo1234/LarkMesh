/** 将共享记忆的受控读写能力暴露给模型。 */
import { defineTool } from "./tool.js";
import { Type } from "typebox";
import type { MessageSource } from "../channels/channel.js";
import { formatMemory, type MemoryStore } from "../memory/store.js";

/** 将写入来源绑定到当前回合，查询只依赖记忆仓库。 */
export const memoryTools = (memory: MemoryStore, source: () => MessageSource) => [memoryWriteTool(memory, source), memorySearchTool(memory, source)];

/** 创建受控的共享记忆写入工具；来源在执行时读取，确保 steer 消息保留自己的飞书来源。 */
function memoryWriteTool(memory: MemoryStore, source: () => MessageSource) {
  return defineTool({
    name: "memory_write",
    label: "记录业务记忆",
    description: "用户明确提供或确认可跨会话复用的事实、规则、决策、约束或长期偏好时，主动写入。默认 conversation 仅本会话可见，个人偏好选 user，仅在明确要求全局共享时选 shared。稳定知识选 durable，近期进展选 daily。每条记忆应独立可理解。不要保存寒暄、临时排查、未确认推测、模型自行生成的结论、聊天记录、凭据或个人敏感信息。",
    parameters: Type.Object({
      visibility: Type.Optional(Type.Union([Type.Literal("shared"), Type.Literal("user"), Type.Literal("conversation")])),
      kind: Type.Union([Type.Literal("daily"), Type.Literal("durable")]),
      title: Type.String({ minLength: 1, maxLength: 80 }),
      content: Type.String({ minLength: 2, maxLength: 8_000 }),
    }),
    /** 执行时获取最新来源，让追问写入正确的消息标识。 */
    execute: async (_toolCallId, params) => {
      const result = await memory.remember({
        kind: params.kind, visibility: params.visibility ?? "conversation",
        title: params.title,
        body: params.content,
        source: source(),
      });
      return {
        content: [{
          type: "text" as const,
          text: result.created
            ? `已写入记忆：${result.document.title}`
            : `相同记忆已存在：${result.document.title}`,
        }],
        details: { id: result.document.id, created: result.created },
      };
    },
  });
}

/** 创建只读记忆检索工具，不向模型暴露任意文件读取能力。 */
export function memorySearchTool(memory: MemoryStore, source?: () => MessageSource) {
  return defineTool({
    name: "memory_search",
    label: "搜索共享业务记忆",
    description: "当前提供的共享记忆不足时，用业务关键词搜索长期和每日 Markdown 记忆。",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 500 }),
    }),
    /** 只返回匹配摘要和计数，不暴露底层存储路径。 */
    execute: async (_toolCallId, params) => {
      const documents = await memory.search(params.query, 8, source?.());
      const text = documents.length
        ? documents.map(formatMemory).join("\n\n")
        : "没有找到相关共享记忆。";
      return {
        content: [{ type: "text" as const, text }],
        details: { count: documents.length },
      };
    },
  });
}
