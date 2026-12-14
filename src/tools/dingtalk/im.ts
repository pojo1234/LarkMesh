import { Type } from "typebox";
import type { DingtalkGateway } from "../../dingtalk/client.js";
import type { MemorySource } from "../../memory/store.js";
import { toolResult } from "../result.js";
import { defineTool } from "../types.js";

export function createDingtalkImTool(gateway: DingtalkGateway, source: () => MemorySource) {
  return defineTool({
    name: "dingtalk_im",
    label: "钉钉消息",
    description: "由钉钉机器人主动向当前钉钉会话发送消息。",
    parameters: Type.Object({
      text: Type.String({ minLength: 1, maxLength: 10_000 }),
    }, { additionalProperties: false }),
    async execute(_id, { text }) {
      const current = source();
      return toolResult(await gateway.sendTo({
        id: current.chatId,
        kind: current.chatType === "p2p" ? "dm" : "group",
      }, { kind: "answer", text }));
    },
  });
}
