/** 会话与调度器只上报活动摘要，具体存储方式由启动入口注入。 */
import type { ChannelPlatform, MessageSource } from "./channels/channel.js";

export interface Activity {
  channel?: ChannelPlatform | "web";
  scope?: string;
  reference?: string;
  kind: "message" | "tool" | "scheduled" | "admin";
  operation: string;
  status: "completed" | "failed" | "denied";
  durationMs?: number;
}

/** 交互和定时任务共用工具指标格式，只记录来源与耗时。 */
export function toolActivity(record: ((event: Activity) => void) | undefined,
  source: MessageSource, reference = source.messageId) {
  if (!record) return undefined;
  return (operation: string, failed: boolean, durationMs?: number) => record({
    channel: source.platform, scope: source.scope, reference, kind: "tool",
    operation, status: failed ? "failed" : "completed", durationMs,
  });
}
