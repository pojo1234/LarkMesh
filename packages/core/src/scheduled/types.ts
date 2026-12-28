/** 定义调度计划、执行状态及渠道投递回执的持久化结构。 */
export type ScheduleDefinition =
  | { kind: "at"; at: string }
  | { kind: "every"; intervalMinutes: number; firstRunAt?: string }
  | { kind: "cron"; expression: string; timezone: string };

import type { ChannelPlatform } from "../channels/channel.js";

/** 定时任务交付按渠道和目标会话保存，调度器只负责通用计划逻辑。 */
export interface ScheduledDeliveryTarget {
  channel: ChannelPlatform | "web";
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

/** 一次投递的所有分段共用运行 ID、渠道、会话和送达时间。 */
export interface ScheduledDeliveryRecord {
  channel: ChannelPlatform | "web";
  messageIds: string[];
  runId: string;
  scope: string;
  deliveredAt: string;
}
