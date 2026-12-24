/** 向模型提供钉钉在线内容读取能力。 */
import type { MessageSource } from "../../channel.js";
import { Type } from "typebox";
import { defineTool } from "../../../tools/tool.js";
import { createReader, type Gateway, id, segment } from "./reader.js";

/** 以当前消息发送者为操作人读取文档资源。 */
export function createDingtalkContentTool(gateway: Gateway, source: () => MessageSource) {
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
    /** 保留调用者指定的文档块范围。 */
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
