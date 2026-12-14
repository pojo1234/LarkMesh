import type { ChannelPlatform } from "../conversation/channel.js";
import type { MemorySource } from "../memory/store.js";

export const channels = ["feishu", "wecom", "dingtalk"] as const;

export interface ChannelPolicy {
  enabled?: boolean;
  mode: "open" | "restricted";
  users: string[];
  chats: string[];
}

export type Policy = Record<ChannelPlatform, ChannelPolicy>;

export class AdminAccessError extends Error {
  constructor() { super("当前渠道或身份未获准执行此操作"); }
}

export function defaultPolicy(): Policy {
  const entry = (): ChannelPolicy => ({ mode: "open", users: [], chats: [] });
  return { feishu: entry(), wecom: entry(), dingtalk: entry() };
}

export function accessFor(policy: Policy, source: Pick<MemorySource, "platform" | "chatId" | "senderOpenId">): boolean {
  const entry = policy[source.platform];
  if (entry.enabled === false) return false;
  if (entry.mode === "open") return true;
  if (!entry.users.length && !entry.chats.length) return false;
  return (!entry.users.length || !!source.senderOpenId && entry.users.includes(source.senderOpenId))
    && (!entry.chats.length || entry.chats.includes(source.chatId));
}

function record(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new TypeError("配置格式不正确");
  return input as Record<string, unknown>;
}

export function validatePolicy(input: unknown): Policy {
  const root = record(input);
  const output = defaultPolicy();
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
