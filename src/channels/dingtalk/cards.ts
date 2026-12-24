/** 构造钉钉 AI 卡片内容并解析用户的单选回调。 */
import type { SelectionCard } from "../../interaction/selection.js";

const catalogId = "https://dingtalk.com/card/a2ui/catalogs/public/catalog.json";
type Component = Record<string, unknown> & { id: string };

/** 将回答或选项转换成卡片组件。 */
export function cardComponents(text: string, selection?: SelectionCard): Component[] {
  const buttons: Component[] = selection?.options.flatMap(({ label, token }, index) => [
    {
      id: `choice-${index}`, component: "Button", child: `choice-label-${index}`,
      action: { event: { name: "larkmesh_selection", context: { actionId: `lmsel:${token}` } } },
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
  if (typeof cardId !== "string" || typeof userId !== "string" || !userId) return;
  /** 限制递归深度，在嵌套回调中查找选项令牌。 */
  const find = (value: unknown, depth: number): string | undefined => {
    if (depth === 0) return;
    if (typeof value === "string" && value.startsWith("lmsel:")) return value.slice(6);
    const item = record(value);
    if (!item) return;
    for (const key of ["actionId", "action_id", "actionData", "a2uiAction", "context", "content", "params"]) {
      const token = find(item[key], depth - 1);
      if (token) return token;
    }
  };
  const token = find(data, 8);
  if (!token || token.split(":", 1)[0] !== cardId) return;
  return { cardId, userId, token };
}
