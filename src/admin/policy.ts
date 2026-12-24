/** 统一校验渠道开关和白名单，供普通消息与定时任务复用。 */
import { channels, type ChannelPlatform, type AccessSource } from "../channels/channel.js";

interface ChannelPolicy {
  enabled?: boolean;
  mode: "open" | "restricted";
  users: string[];
  chats: string[];
}

export type Policy = Record<ChannelPlatform, ChannelPolicy>;

/** 为各渠道创建独立的默认开放策略。 */
export function defaultPolicy(): Policy {
  /** 每个渠道单独创建白名单数组。 */
  const entry = (): ChannelPolicy => ({ mode: "open", users: [], chats: [] });
  return { feishu: entry(), wecom: entry(), dingtalk: entry() };
}

/** 白名单模式至少配置一项，用户与会话同时配置时必须都匹配。 */
export function accessFor(policy: Policy, source: AccessSource): boolean {
  const entry = policy[source.platform];
  if (entry.enabled === false) return false;
  if (entry.mode === "open") return true;
  if (!entry.users.length && !entry.chats.length) return false;
  return (!entry.users.length || !!source.senderOpenId && entry.users.includes(source.senderOpenId))
    && (!entry.chats.length || entry.chats.includes(source.chatId));
}

/** 拒绝数组和非对象策略。 */
function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("配置格式不正确");
  return input as Record<string, unknown>;
}

/** 按已知渠道验证策略，并清理重复的白名单 ID。 */
export function validatePolicy(input: unknown): Policy {
  const root = record(input);
  const output = defaultPolicy();
  /** 限制白名单数量并拒绝含空白或控制字符的标识。 */
  const ids = (value: unknown): string[] => {
    if (!Array.isArray(value) || value.length > 200 || value.some((id) =>
      typeof id !== "string" || !id.trim() || id.length > 256 || /[\s\p{Cc}]/u.test(id),
    )) throw new TypeError("白名单必须是最多 200 个有效 ID");
    return [...new Set(value)];
  };
  for (const channel of channels) {
    const entry = record(root[channel]);
    if (entry.mode !== "open" && entry.mode !== "restricted" && entry.mode !== "paused") throw new TypeError("渠道模式不正确");
    if (entry.enabled !== undefined && typeof entry.enabled !== "boolean") throw new TypeError("渠道开关不正确");
    const users = ids(entry.users);
    const chats = ids(entry.chats);
    output[channel] = {
      enabled: entry.mode === "paused" ? false : entry.enabled,
      mode: entry.mode === "paused" ? (users.length || chats.length ? "restricted" : "open") : entry.mode,
      users,
      chats,
    };
  }
  return output;
}
