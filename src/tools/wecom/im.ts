import { Type } from "typebox";
import type { MemorySource } from "../../memory/store.js";
import type { WecomGateway } from "../../wecom/client.js";
import { defineTool } from "../types.js";

/** 企业微信主动发送能力仍暴露为通用 Tool，由模型基于当前来源决定目标。 */
export function createWecomTools(gateway: WecomGateway, source: () => MemorySource) {
  return [defineTool({
    name: "wecom_im",
    label: "企业微信消息",
    description: "主动向企业微信用户或群聊发送应用消息。",
    parameters: Type.Object({
      action: Type.Literal("send_message"),
      chatId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      text: Type.String({ minLength: 1, maxLength: 10_000 }),
    }),
    async execute(_toolCallId, params) {
      const chatId = params.chatId ?? source().chatId;
      if (!chatId) throw new Error("企微发送目标缺少 chatId");
      const sent = await gateway.send(chatId, { kind: "answer", text: params.text });
      return {
        content: [{ type: "text" as const, text: `企微消息已发送，message_id=${sent.messageId}` }],
        details: { messageId: sent.messageId, chatId },
      };
    },
  })];
}
