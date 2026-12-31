/** 将通用回复转换为飞书卡片，处理文本格式和分段。 */
import type { OutboundMessage } from "../channel.js";
import { defaultAssistantName } from "../../config.js";

/** 清理纯文本字段中的特殊字符。 */
const plain = (value: string): string => Array.from(value)
  .map((character) => "&<>*~[]()#_".includes(character) ? `&#${character.codePointAt(0)};` : character)
  .join("");

/** 将常用 Markdown 语法适配为飞书卡片支持的格式。 */
const richText = (value: string): string => {
  const headings = value.replace(/^\s*#{1,6}\s+(.+)$/gm, "**$1**");
  return headings
    .split(/(\*\*[^*\n]+\*\*)/)
    .map((part) => part.startsWith("**") && part.endsWith("**") && part.length > 4
      ? ` **${plain(part.slice(2, -2))}** `
      : plain(part.replaceAll("**", "")))
    .join("")
    .trim();
};

/** 按 Unicode 字符拆分超长答案，避免截断代理对或超过飞书卡片限制。 */
export const splitCardText = (value: string, maxCharacters = 6_000): string[] => {
  const characters = Array.from(value || "（模型未返回文本）");
  const chunks: string[] = [];
  for (let index = 0; index < characters.length; index += maxCharacters) {
    chunks.push(characters.slice(index, index + maxCharacters).join(""));
  }
  return chunks;
};

/** 将内部消息转换为 Card 2.0；回答保持轻量，状态和错误使用标题区分。 */
export const buildFeishuCard = (message: OutboundMessage, agentName: string = defaultAssistantName): object => {
  const text = message.text || "（无内容）";
  const card: Record<string, unknown> = {
    schema: "2.0",
    config: {
      width_mode: "default",
      update_multi: true,
      enable_forward: false,
      summary: { content: text.replace(/[*#]/g, "").slice(0, 80) },
    },
    body: {
      direction: "vertical",
      padding: "12px 16px 16px 16px",
      vertical_spacing: "12px",
      elements: [{
        tag: "markdown",
        content: richText(text),
        text_size: "normal",
      }],
    },
  };
  if (message.kind !== "answer") {
    card.header = {
      template: message.kind === "error" ? "red" : message.kind === "welcome" ? "blue" : "default",
      title: {
        tag: "plain_text",
        content: message.title ?? (message.kind === "welcome" ? `你好，我是${agentName}` : agentName),
      },
    };
  }
  return card;
};
