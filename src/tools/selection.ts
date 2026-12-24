/** 提供跨渠道单选交互，等待时限受当前消息的剩余时间约束。 */
import type { MessageSource } from "../channels/channel.js";
import { Type } from "typebox";
import type { AgentTurnRequest } from "../agent/runtime.js";
import type { SelectionCard, SelectionRequests } from "../interaction/selection.js";
import { defineTool, toolResult } from "./tool.js";

/** 校验候选项，预留最终回复时间并委托渠道投递卡片。 */
export function createSelectionTool(
  requests: SelectionRequests,
  current: () => AgentTurnRequest,
  publish: (source: MessageSource, card: SelectionCard) => Promise<unknown>,
) {
  return defineTool({
    name: "request_selection",
    label: "请用户选择",
    description: "当存在多个真实候选项且必须由提问者决定时，发送单选卡片并等待点击。只有 status 为 selected 时才使用 selection.value。超时或取消后应告知用户，不要代选或重复发卡。",
    parameters: Type.Object({
      question: Type.String({ minLength: 1, maxLength: 80 }),
      options: Type.Array(Type.Object({
        label: Type.String({ minLength: 1, maxLength: 24 }),
        value: Type.String({ minLength: 1, maxLength: 200 }),
      }, { additionalProperties: false }), { minItems: 2, maxItems: 6 }),
    }, { additionalProperties: false }),
    /** 给最终回复预留时间，在回合取消时同步结束等待。 */
    async execute(_id, { question, options }) {
      const request = current();
      if (Date.now() + 10_000 >= (request.deadlineAt ?? Infinity)) {
        return toolResult({ status: "expired" });
      }
      const timeout = Math.min(60_000, (request.deadlineAt ?? Infinity) - Date.now() - 5000);
      return toolResult(await requests.request(
        request.source, question, options, timeout,
        (card) => publish(request.source, card),
        request.signal,
      ));
    },
  });
}
