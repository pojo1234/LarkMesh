/** 构造钉钉 AI 卡片内容并解析用户的单选回调。 */
import { selectionKey, selectionTokenFromKey, type SelectionCard } from "../../interaction/selection.js";

const catalogId = "https://dingtalk.com/card/a2ui/catalogs/public/catalog.json";
type Component = Record<string, unknown> & { id: string };

/** 将回答或选项转换成卡片组件。 */
export function cardComponents(text: string, selection?: SelectionCard): Component[] {
  const buttons: Component[] = selection?.options.flatMap(({ label, token }, index) => [
    {
      id: `choice-${index}`, component: "Button", child: `choice-label-${index}`,
      action: { event: { name: "dofinch_selection", context: { actionId: selectionKey(token) } } },
    },
    { id: `choice-label-${index}`, component: "Text", text: label },
  ]) ?? [];
  return [
    { id: "root", component: "Column", children: ["answer", ...buttons.filter(({ component }) => component === "Button").map(({ id }) => id)] },
    { id: "answer", component: "Text", text },
    ...buttons,
  ];
}

/** 组装卡片创建和刷新所需的消息序列。 */
export function cardMessages(surfaceId: string, components: Component[], creating: boolean): string[] {
  const messages = [
    ...(creating ? [
      { createSurface: { surfaceId, catalogId } },
      { updateDataModel: { surfaceId, path: "/", value: {} } },
    ] : []),
    { updateComponents: { surfaceId, components } },
  ];
  return messages.map((message) => JSON.stringify({ version: "v1.0", ...message }));
}

/** 将可选回调字段收窄为对象。 */
function record(input: unknown): Record<string, unknown> | undefined {
  if (typeof input === "string") {
    try { return record(JSON.parse(input)); } catch { return undefined; }
  }
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
}

/** 从卡片事件提取选择人和选项凭据。 */
export function parseDingtalkSelection(raw: unknown): { userId: string; token: string; cardId: string } | undefined {
  const data = record(raw);
  if (!data) return;
  const cardId = data.outTrackId ?? data.out_track_id;
  const userId = data.userId ?? data.user_id;
  if (typeof cardId !== "string" || !cardId || typeof userId !== "string" || !userId) return;
  // Stream 的 value、content 可能同时包含同一动作。拒绝相互矛盾的按钮或跨卡令牌。
  const tokens = new Set<string>();
  const find = (value: unknown, depth: number): void => {
    if (depth === 0) return;
    const token = selectionTokenFromKey(value);
    if (token !== undefined) {
      tokens.add(token);
      return;
    }
    if (Array.isArray(value)) {
      for (const child of value) find(child, depth - 1);
      return;
    }
    const item = record(value);
    if (!item) return;
    for (const key of ["actionId", "action_id", "actionIds", "cardPrivateData", "actionData",
      "a2uiAction", "a2uiEvent", "action", "event", "name", "value", "context", "content", "params"]) {
      if (Object.hasOwn(item, key)) find(item[key], depth - 1);
    }
  };
  find(data, 12);
  const [token] = tokens;
  if (tokens.size !== 1 || !token?.startsWith(`${cardId}:`) || !/^\d+$/.test(token.slice(cardId.length + 1))) return;
  return { cardId, userId, token };
}
