/** 将模型发起的钉钉消息投递到请求所在的私聊或群聊。 */
import type { MessageSource } from "../../channel.js";
import { dingtalkTarget } from "../events.js";
import { Type } from "typebox";
import type { DingtalkGateway } from "../client.js";
import { defineTool, toolResult } from "../../../tools/tool.js";

/** 主动发送只能使用当前会话的真实目标。 */
export function createDingtalkImTool(gateway: DingtalkGateway, source: () => MessageSource) {
  return defineTool({
    name: "dingtalk_im",
    label: "钉钉消息",
    description: "由钉钉机器人主动向当前钉钉会话发送消息。",
    parameters: Type.Object({
      text: Type.String({ minLength: 1, maxLength: 10_000 }),
    }, { additionalProperties: false }),
    /** 从当前消息解析目标，模型不能自行替换收件人。 */
    async execute(_id, { text }) {
      return toolResult(await gateway.sendTo(dingtalkTarget(source()), { kind: "answer", text }));
    },
  });
}
