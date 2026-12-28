/** 校验一次性、固定间隔与 Cron 计划，计算执行时间。 */
import { CronExpressionParser } from "cron-parser";
import type { ScheduleDefinition } from "./types.js";

/** 解析含明确时区的时间，避免依赖服务器本地时区。 */
const date = (value: string, field: string): Date => {
  if (!/(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    throw new Error(`${field} 必须是带时区的 ISO 时间`);
  }
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new Error(`${field} 必须是带时区的 ISO 时间`);
  return parsed;
};

/** 使用运行时支持的时区列表校验 Cron 时区。 */
const validTimezone = (timezone: string): void => {
  try {
    new Intl.DateTimeFormat("zh-CN", { timeZone: timezone }).format(new Date());
  } catch {
    throw new Error(`无效时区: ${timezone}`);
  }
};

/** 校验模型提交的结构化计划，拒绝过去时间、过短周期和无效 Cron。 */
export function nextRun(schedule: ScheduleDefinition, after: Date): Date | undefined {
  if (schedule.kind === "at") {
    const at = date(schedule.at, "at");
    return at > after ? at : undefined;
  }
  if (schedule.kind === "every") {
    if (!Number.isInteger(schedule.intervalMinutes)
      || schedule.intervalMinutes < 1
      || schedule.intervalMinutes > 525_600) {
      throw new Error("intervalMinutes 必须是 1 到 525600 之间的整数");
    }
    const interval = schedule.intervalMinutes * 60_000;
    if (!schedule.firstRunAt) return new Date(after.getTime() + interval);
    const first = date(schedule.firstRunAt, "firstRunAt");
    if (first > after) return first;
    const elapsed = after.getTime() - first.getTime();
    return new Date(first.getTime() + (Math.floor(elapsed / interval) + 1) * interval);
  }
  validTimezone(schedule.timezone);
  const expression = CronExpressionParser.parse(schedule.expression, {
    currentDate: after,
    tz: schedule.timezone,
  });
  return expression.next().toDate();
}

/** 从当前时间推导新建或恢复后的首次执行时刻。 */
export function initialNextRun(schedule: ScheduleDefinition, now = new Date()): Date {
  const next = nextRun(schedule, now);
  if (!next) throw new Error("一次性任务的执行时间必须晚于当前时间");
  return next;
}

/** 把持久化的计划转换成用户可读的说明。 */
export function describeSchedule(schedule: ScheduleDefinition): string {
  if (schedule.kind === "at") return `一次性执行：${schedule.at}`;
  if (schedule.kind === "every") {
    return `每 ${schedule.intervalMinutes} 分钟执行${schedule.firstRunAt ? `，首次 ${schedule.firstRunAt}` : ""}`;
  }
  return `Cron ${schedule.expression}（${schedule.timezone}）`;
}
