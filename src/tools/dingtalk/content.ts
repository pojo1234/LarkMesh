import { Type } from "typebox";
import type { MemorySource } from "../../memory/store.js";
import { defineTool } from "../types.js";
import { createReader, type Gateway, id, segment } from "./reader.js";

export function createDingtalkContentTool(gateway: Gateway, source: () => MemorySource) {
  const read = createReader(gateway, source);
  return defineTool({
    name: "dingtalk_content",
    label: "钉钉文档",
    description: "用发起人身份按 docKey 读取钉钉文档正文块。可指定起止索引分段读取。在线表格使用 dingtalk_sheets，多维表使用 dingtalk_ai_table。",
    parameters: Type.Object({
      action: Type.Literal("list_blocks"),
      docKey: id,
      startIndex: Type.Optional(Type.Integer({ minimum: 0 })),
      endIndex: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
    async execute(_id, { docKey, startIndex, endIndex }) {
      const query: Record<string, string> = {};
      if (startIndex !== undefined) query.startIndex = String(startIndex);
      if (endIndex !== undefined) {
        if (endIndex < (startIndex ?? 0)) throw new Error("结束索引不能小于起始索引");
        query.endIndex = String(endIndex);
      }
      return read(`/v1.0/doc/suites/documents/${segment(docKey)}/blocks`, {}, "GET", query);
    },
  });
}
