export type ScheduleDefinition =
  | { kind: "at"; at: string }
  | { kind: "every"; intervalMinutes: number; firstRunAt?: string }
  | { kind: "cron"; expression: string; timezone: string };

export interface ScheduledDeliveryTarget {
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
  status: "running" | "completed" | "failed";
  startedAt: string;
  completedAt?: string;
  result?: string;
  feishuMessageId?: string;
  contextAttached: boolean;
  error?: string;
}

export interface ScheduledDeliveryRecord {
  feishuMessageId: string;
  jobId: string;
  runId: string;
  scope: string;
  deliveredAt: string;
}
