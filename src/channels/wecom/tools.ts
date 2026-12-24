/** 提供企业微信机器人消息工具，复用当前渠道的发送连接。 */
import type { MessageSource } from "../channel.js";
import { Type } from "typebox";
import type { WecomGateway } from "./client.js";
import { defineTool } from "../../tools/tool.js";

/** 企业微信主动发送能力仍暴露为通用 Tool，由模型基于当前来源决定目标。 */
export function createWecomTools(gateway: WecomGateway, source: () => MessageSource) {
  return [defineTool({
    name: "wecom_im",
    label: "企业微信消息",
    description: "主动向企业微信用户或群聊发送应用消息。",
    parameters: Type.Object({
      action: Type.Literal("send_message"),
      chatId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      text: Type.String({ minLength: 1, maxLength: 10_000 }),
    }),
    /** 未指定目标时沿用当前请求所在会话。 */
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
