export type ScheduleDefinition =
  | { kind: "at"; at: string }
  | { kind: "every"; intervalMinutes: number; firstRunAt?: string }
  | { kind: "cron"; expression: string; timezone: string };

import type { ChannelPlatform } from "../conversation/channel.js";

/** 定时任务交付按渠道和目标会话保存，调度器只负责通用计划逻辑。 */
export interface ScheduledDeliveryTarget {
  channel: ChannelPlatform;
  chatId: string;
  scope: string;
  rootMessageId?: string;
  threadId?: string;
}

export interface ScheduledJob {
  id: string;
  name: string;
  schedule: ScheduleDefinition;
  instruction: string;
  creatorOpenId: string;
  delivery: ScheduledDeliveryTarget;
  enabled: boolean;
  nextRunAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledRun {
  id: string;
  jobId: string;
  scheduledAt: string;
  idempotencyKey: string;
  status: "running" | "completed" | "failed" | "skipped";
  startedAt: string;
  completedAt?: string;
  result?: string;
  deliveredMessageId?: string;
  contextAttached: boolean;
  error?: string;
}

/** 保存渠道化外部消息回执，供用户按消息或运行记录继续追问。 */
export interface ScheduledDeliveryRecord {
  channel: ChannelPlatform;
  messageId: string;
  jobId: string;
  runId: string;
  scope: string;
  deliveredAt: string;
}
