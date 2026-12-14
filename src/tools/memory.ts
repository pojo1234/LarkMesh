import { defineTool } from "./types.js";
import { Type } from "typebox";
import type { MemoryStore, MemorySource } from "../memory/store.js";

export const memoryTools = (memory: MemoryStore, source: () => MemorySource) => [memoryWriteTool(memory, source), memorySearchTool(memory)];

/** 创建受控的共享记忆写入工具；来源在执行时读取，确保 steer 消息保留自己的飞书来源。 */
function memoryWriteTool(memory: MemoryStore, source: () => MemorySource) {
  return defineTool({
    name: "memory_write",
    label: "记录共享业务记忆",
    description: "用户明确提供或确认可跨会话复用的事实、规则、决策、约束或长期偏好时，主动写入。稳定知识选 durable，近期进展选 daily。每条记忆应独立可理解。不要保存寒暄、临时排查、未确认推测、模型自行生成的结论、聊天记录、凭据或个人敏感信息。",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("daily"), Type.Literal("durable")]),
      title: Type.String({ minLength: 1, maxLength: 80 }),
      content: Type.String({ minLength: 2, maxLength: 8_000 }),
    }),
    execute: async (_toolCallId, params) => {
      const result = await memory.remember({
        kind: params.kind,
        title: params.title,
        body: params.content,
        source: source(),
      });
      return {
        content: [{
          type: "text" as const,
          text: result.created
            ? `已写入共享记忆：${result.document.title}`
            : `相同共享记忆已存在：${result.document.title}`,
        }],
        details: { id: result.document.id, created: result.created },
      };
    },
  });
}

/** 创建只读记忆检索工具，不向模型暴露任意文件读取能力。 */
function memorySearchTool(memory: MemoryStore) {
  return defineTool({
    name: "memory_search",
    label: "搜索共享业务记忆",
    description: "当前提供的共享记忆不足时，用业务关键词搜索长期和每日 Markdown 记忆。",
    parameters: Type.Object({
      query: Type.String({ minLength: 1, maxLength: 500 }),
    }),
    execute: async (_toolCallId, params) => {
      const documents = await memory.search(params.query);
      const text = documents.length
        ? documents.map((document) => {
          const sourceType = document.sources.at(-1)?.scope.split(":", 1)[0] ?? "unknown";
          return `[${document.id}] ${document.body}\n类型: ${document.kind}; 记录时间: ${document.updatedAt}; 来源: ${sourceType}`;
        }).join("\n\n")
        : "没有找到相关共享记忆。";
      return {
        content: [{ type: "text" as const, text }],
        details: { count: documents.length },
      };
    },
  });
}
