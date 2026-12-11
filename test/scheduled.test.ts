import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PiAgent } from "../src/agent/pi.js";
import type { AgentRuntime, AgentTurnRequest, ExternalContextEntry } from "../src/agent/runtime.js";
import { scheduledTools } from "../src/tools/scheduled.js";
import { ConversationStore } from "../src/conversation/repository.js";
import { ScheduledTaskRunner, ScheduledTaskScheduler } from "../src/scheduled/scheduler.js";
import { initialNextRun } from "../src/scheduled/schedule.js";
import { ScheduledJobService } from "../src/scheduled/service.js";
import { ScheduledStore } from "../src/scheduled/store.js";
import type { ScheduledDeliveryTarget, ScheduledJob } from "../src/scheduled/types.js";
import { initDataPaths } from "../src/storage.js";

const execute = async (service: ScheduledJobService, name: string, source: () => any, params: unknown) => {
  const tool = scheduledTools(service, source).find((item) => item.name === name);
  assert.ok(tool);
  return (tool.execute as any)("call-1", params);
};

test("creates and manages a scheduled job for the current creator and scope", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-scheduled-tools-"));
  try {
    const paths = await initDataPaths(root);
    const store = new ScheduledStore(paths);
    const service = new ScheduledJobService(store);
    const source = () => ({
      platform: "feishu" as const,
      messageId: "om_create",
      chatId: "oc_group",
      chatType: "group",
      scope: "group:oc_group",
      senderOpenId: "ou_owner",
    });
    const created = await execute(service, "scheduled_task", source, {
      action: "create",
      name: "每日巡检",
      instruction: "汇总线上问题",
      schedule: { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    });
    const job = await store.readJob(created.details.jobId);
    assert.equal(job?.creatorOpenId, "ou_owner");
    assert.equal(job?.delivery.scope, "group:oc_group");
    assert.equal(job?.enabled, true);
    await execute(service, "scheduled_task", source, { action: "pause", jobId: job?.id });
    assert.equal((await store.readJob(created.details.jobId))?.enabled, false);
    const listed = await execute(service, "scheduled_task", source, { action: "list" });
    assert.match(listed.content[0].text, /暂停｜每日巡检/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("computes common five-field cron expressions in the requested timezone", () => {
  const next = initialNextRun(
    { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    new Date("2026-12-07T02:00:00.000Z"),
  );
  assert.equal(next.toISOString(), "2026-12-08T01:00:00.000Z");
});

test("normalizes relative delays to a one-time absolute schedule", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-scheduled-after-"));
  try {
    const store = new ScheduledStore(await initDataPaths(root));
    const service = new ScheduledJobService(store);
    const created = await execute(service, "scheduled_task", () => ({
      platform: "feishu" as const,
      messageId: "om_after",
      chatId: "oc_group",
      chatType: "group",
      scope: "group:oc_group",
      senderOpenId: "ou_owner",
    }), {
      action: "create",
      name: "十秒后提醒",
      instruction: "发送测试消息",
      schedule: { kind: "after", delaySeconds: 10 },
    });
    const job = await store.readJob(created.details.jobId);
    assert.equal(job?.schedule.kind, "at");
    assert.equal(job?.nextRunAt, job?.schedule.kind === "at" ? job.schedule.at : undefined);
    assert.equal(new Date(job!.nextRunAt).getTime() - new Date(job!.createdAt).getTime(), 10_000);
    assert.match(job!.nextRunAt, /Z$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects absolute schedules without an explicit timezone", () => {
  assert.throws(
    () => initialNextRun(
      { kind: "at", at: "2026-12-08T09:00:00" },
      new Date("2026-12-07T00:00:00.000Z"),
    ),
    /带时区/,
  );
});

test("runs a due task once, pushes its result, and attaches it to the conversation", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-scheduled-runner-"));
  try {
    const paths = await initDataPaths(root);
    const store = new ScheduledStore(paths);
    const jobs = new ScheduledJobService(store);
    const appended: ExternalContextEntry[] = [];
    const requests: AgentTurnRequest[] = [];
    const agent: AgentRuntime = {
      supportsImages: false,
      async run(request) {
        requests.push(request);
        return { sessionId: "scheduled-session", text: "巡检完成：没有发现异常。" };
      },
      async analyzeImage() {
        throw new Error("unused");
      },
      async appendExternalContext(entry) {
        appended.push(entry);
      },
    };
    const sent: ScheduledDeliveryTarget[] = [];
    const publisher = {
      async sendScheduled(target: ScheduledDeliveryTarget) {
        sent.push(target);
        return { messageId: "om_scheduled_result", threadId: target.threadId };
      },
    };
    const scheduledAt = "2026-12-07T01:00:00.000Z";
    const job: ScheduledJob = {
      id: "job-1",
      name: "测试巡检",
      schedule: { kind: "at", at: scheduledAt },
      instruction: "检查系统状态",
      creatorOpenId: "ou_owner",
      delivery: { channel: "feishu", chatId: "oc_group", scope: "group:oc_group" },
      enabled: true,
      nextRunAt: scheduledAt,
      createdAt: scheduledAt,
      updatedAt: scheduledAt,
    };
    await store.writeJob(job);
    const scheduler = new ScheduledTaskScheduler(
      store,
      jobs,
      new ScheduledTaskRunner(store, agent, new Map([["feishu", publisher]])),
    );
    await scheduler.tick(new Date("2026-12-07T01:00:01.000Z"));
    await scheduler.tick(new Date("2026-12-07T01:00:02.000Z"));

    const runs = await store.listRuns();
    assert.equal(runs.length, 1);
    assert.equal(runs[0]?.status, "completed");
    assert.equal(runs[0]?.contextAttached, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.allowScheduling, false);
    assert.equal(sent.length, 1);
    assert.equal(appended[0]?.scope, "group:oc_group");
    assert.match(appended[0]?.content ?? "", /巡检完成/);
    assert.equal((await store.readJob("job-1"))?.enabled, false);
    assert.equal((await store.readDelivery("om_scheduled_result"))?.runId, runs[0]?.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("persists a scheduled result in the target Pi conversation without a model turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-scheduled-context-"));
  try {
    const paths = await initDataPaths(root);
    const agent = new PiAgent({
      enabled: true,
      provider: "test",
      modelId: "test",
      baseUrl: "http://localhost",
      api: "openai-responses",
      apiKey: "test",
      thinkingLevel: "off",
      vision: false,
    }, paths, join(root, "skills"), new ConversationStore(paths), () => [], "测试提示词");
    await agent.appendExternalContext({
      scope: "group:oc_group",
      customType: "scheduled_result",
      content: "<scheduled_result>巡检完成</scheduled_result>",
      details: { runId: "run-1" },
    });
    const binding = await new ConversationStore(paths).readBinding("group:oc_group");
    assert.ok(binding?.sessionFile);
    assert.match(await readFile(binding.sessionFile, "utf8"), /scheduled_result/);
    assert.match(await readFile(binding.sessionFile, "utf8"), /巡检完成/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("records and announces a scheduled execution failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-scheduled-failure-"));
  try {
    const paths = await initDataPaths(root);
    const store = new ScheduledStore(paths);
    const run = {
      id: "run-failed",
      jobId: "job-failed",
      scheduledAt: "2026-12-07T01:00:00.000Z",
      idempotencyKey: "job-failed:2026-12-07T01:00:00.000Z",
      status: "running" as const,
      startedAt: "2026-12-07T01:00:00.000Z",
      contextAttached: false,
    };
    await store.claimRun(run);
    const announcements: string[] = [];
    const agent: AgentRuntime = {
      supportsImages: false,
      async run() { throw new Error("model unavailable"); },
      async analyzeImage() { throw new Error("unused"); },
    };
    const job: ScheduledJob = {
      id: "job-failed",
      name: "失败巡检",
      schedule: { kind: "at", at: run.scheduledAt },
      instruction: "检查系统状态",
      creatorOpenId: "ou_owner",
      delivery: { channel: "feishu", chatId: "oc_group", scope: "group:oc_group" },
      enabled: false,
      nextRunAt: run.scheduledAt,
      createdAt: run.scheduledAt,
      updatedAt: run.scheduledAt,
    };
    const runner = new ScheduledTaskRunner(store, agent, new Map([["feishu", {
      async sendScheduled(_target, message) {
        announcements.push(message.text);
        return { messageId: "om_failed" };
      },
    }]]));
    await assert.rejects(runner.execute(job, run), /model unavailable/);
    assert.equal((await store.readRun(run.id))?.status, "failed");
    assert.match(announcements[0] ?? "", /执行失败/);
    assert.equal((await store.readDelivery("om_failed"))?.runId, run.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
