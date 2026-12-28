import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Value } from "typebox/value";
import { botScopeKind } from "../packages/core/src/channels/channel.js";
import { conversationStore, scheduledStore } from "./support/stores.js";
import { PiAgent } from "../packages/core/src/agent/pi.js";
import type { AgentRuntime, AgentTurnRequest, ExternalContextEntry } from "../packages/core/src/agent/runtime.js";
import { scheduledCommand, scheduledTools } from "../packages/core/src/tools/scheduled.js";
import { ScheduledTaskRunner, ScheduledTaskScheduler } from "../packages/core/src/scheduled/scheduler.js";
import { initialNextRun } from "../packages/core/src/scheduled/schedule.js";
import { ScheduledJobService } from "../packages/core/src/scheduled/service.js";
import type { ScheduledDeliveryTarget, ScheduledJob } from "../packages/core/src/scheduled/types.js";
import { initDataPaths } from "../packages/core/src/storage.js";

/** 调用已装配的任务工具，验证真实的参数分派逻辑。 */
const execute = async (service: ScheduledJobService, name: string, source: () => any, params: unknown) => {
  const tool = scheduledTools(service, source).find((item) => item.name === name);
  assert.ok(tool);
  return (tool.execute as any)("call-1", params);
};

test("creates and manages a scheduled job for the current creator and scope", async () => {
  const store = scheduledStore();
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
});

test("computes common five-field cron expressions in the requested timezone", () => {
  const next = initialNextRun(
    { kind: "cron", expression: "0 9 * * *", timezone: "Asia/Shanghai" },
    new Date("2026-12-07T02:00:00.000Z"),
  );
  assert.equal(next.toISOString(), "2026-12-08T01:00:00.000Z");
});

test("normalizes relative delays to a one-time absolute schedule", async () => {
  const store = scheduledStore();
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
  const store = scheduledStore();
  const appended: ExternalContextEntry[] = [];
  const requests: AgentTurnRequest[] = [];
  const agent: AgentRuntime = {
    async run(request) {
      requests.push(request);
      return { sessionId: "scheduled-session", text: "巡检完成：没有发现异常。" };
    },
    async appendExternalContext(entry) {
      appended.push(entry);
    },
  };
  const sent: ScheduledDeliveryTarget[] = [];
  const publisher = {
    async sendScheduled(target: ScheduledDeliveryTarget) {
      sent.push(target);
      return { messageId: "om_scheduled_result", messageIds: ["om_scheduled_result", "part-2"] };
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
  await store.insertJob(job);
  const scheduler = new ScheduledTaskScheduler(
    store,
    new ScheduledTaskRunner(store, agent, publisher.sendScheduled),
  );
  const due = new Date("2026-12-07T01:00:01.000Z");
  await Promise.all([scheduler.tick(due), scheduler.tick(due)]);
  await scheduler.tick(new Date("2026-12-07T01:00:02.000Z"));

  const runs = [...store.runs.values()];
  assert.equal(runs.length, 1);
  assert.equal(runs[0]?.status, "completed");
  assert.equal(runs[0]?.contextAttached, true);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.scheduled, true);
  assert.equal(sent.length, 1);
  assert.equal(appended[0]?.scope, "group:oc_group");
  assert.match(appended[0]?.content ?? "", /巡检完成/);
  assert.equal((await store.readJob("job-1"))?.enabled, false);
  assert.equal((await store.readDeliveredRun("feishu", "om_scheduled_result"))?.id, runs[0]?.id);
  const jobs = new ScheduledJobService(store);
  const source = requests[0]!.source;
  assert.equal((await jobs.result({ messageId: "part-2" }, source)).id, runs[0]?.id);
  await assert.rejects(jobs.result({ messageId: "part-2" }, {
    ...source, scope: "group:other", senderOpenId: "other",
  }), /无权读取/);
});

test("机器人不匹配时保留任务，恢复后提前执行一次，停机等到回执保存", async () => {
  const store = scheduledStore();
  const jobs = new ScheduledJobService(store);
  const source = {
    platform: "wecom" as const, messageId: "origin", chatType: "single", chatId: "u:1",
    scope: "wecom:bot:dm:u:1", senderOpenId: "u:1",
  };
  const job = await jobs.create({
    name: "提醒", instruction: "通知", schedule: { kind: "after", delaySeconds: 60 },
  }, source);
  await jobs.mutate("run_now", job.id, source);
  let bot = "other";
  let release!: () => void;
  const delivery = new Promise<void>((resolve) => { release = resolve; });
  const runner = new ScheduledTaskRunner(store, {
    /** 无模型执行，投递时等待测试放行。 */
    async run() { return { text: "提醒" }; },
  }, async () => {
    await delivery;
    return { messageId: "receipt" };
  });
  const scheduler = new ScheduledTaskScheduler(store, runner, 1000,
    (target) => !!botScopeKind("wecom", bot, target.chatId, target.scope));
  await scheduler.tick();
  assert.equal(store.runs.size, 0);
  assert.equal((await store.readJob(job.id))?.enabled, true);
  bot = "bot";
  const tick = scheduler.tick();
  let stopped = false;
  const stop = scheduler.stop().then(() => { stopped = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(stopped, false);
  assert.equal((await store.readJob(job.id))?.enabled, false);
  release();
  await stop;
  assert.equal((await store.readDeliveredRun("wecom", "receipt"))?.jobId, job.id);
  await tick;
});

test("persists a scheduled result in the target Pi conversation without a model turn", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-scheduled-context-"));
  try {
    const paths = await initDataPaths(root);
    const conversations = conversationStore();
    const agent = new PiAgent({
      enabled: true,
      provider: "test",
      modelId: "test",
      baseUrl: "http://localhost",
      api: "openai-responses",
      apiKey: "test",
      thinkingLevel: "off",
      vision: false,
    }, paths, join(root, "skills"), conversations, () => [], "测试提示词");
    await agent.appendExternalContext({
      scope: "group:oc_group",
      customType: "scheduled_result",
      content: "<scheduled_result>巡检完成</scheduled_result>",
      details: { runId: "run-1" },
    });
    const binding = conversations.bindings.get("group:oc_group");
    assert.ok(binding?.sessionFile);
    assert.match(await readFile(binding.sessionFile, "utf8"), /scheduled_result/);
    assert.match(await readFile(binding.sessionFile, "utf8"), /巡检完成/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("records and announces a scheduled execution failure", async () => {
  const store = scheduledStore();
  const run = {
    id: "run-failed",
    jobId: "job-failed",
    scheduledAt: "2026-12-07T01:00:00.000Z",
    idempotencyKey: "job-failed:2026-12-07T01:00:00.000Z",
    status: "running" as const,
    startedAt: "2026-12-07T01:00:00.000Z",
    contextAttached: false,
  };
  const announcements: string[] = [];
  const agent: AgentRuntime = {
    async run() { throw new Error("model unavailable"); },
  };
  const job: ScheduledJob = {
    id: "job-failed",
    name: "失败巡检",
    schedule: { kind: "at", at: run.scheduledAt },
    instruction: "检查系统状态",
    creatorOpenId: "ou_owner",
    delivery: { channel: "feishu", chatId: "oc_group", scope: "group:oc_group" },
    enabled: true,
    nextRunAt: run.scheduledAt,
    createdAt: run.scheduledAt,
    updatedAt: run.scheduledAt,
  };
  await store.insertJob(job);
  assert.ok(await store.claimRun(run));
  const runner = new ScheduledTaskRunner(store, agent, async (_target, message) => {
    announcements.push(message.text);
    return { messageId: "om_failed" };
  });
  const writes: string[] = [];
  const update = store.updateRun;
  /** 失败通知只追加回执，避免再次写入同一失败状态。 */
  store.updateRun = async (item) => { writes.push(item.status); await update(item); };
  await assert.rejects(runner.execute(job, run), /model unavailable/);
  assert.deepEqual(writes, ["failed"]);
  assert.equal((await store.readRun(run.id))?.status, "failed");
  assert.match(announcements[0] ?? "", /执行失败/);
  assert.equal((await store.readDeliveredRun("feishu", "om_failed"))?.id, run.id);
});

test("企微私聊任务保留私聊来源，消息送达后回执写入异常不触发第二次通知", async () => {
  const store = scheduledStore();
  const service = new ScheduledJobService(store);
  const source = {
    platform: "wecom" as const, messageId: "origin", chatType: "single", chatId: "u:1",
    scope: "wecom:bot:dm:u:1", senderOpenId: "u:1",
  };
  const job = await service.create({
    name: "提醒", instruction: "通知", schedule: { kind: "after", delaySeconds: 60 },
  }, source);
  let sends = 0;
  const runner = new ScheduledTaskRunner(store, {
    async run(request) {
      assert.equal(request.source.chatType, "p2p");
      assert.equal(request.source.scope, source.scope);
      return { sessionId: "task", text: "通知" };
    },
  }, async () => {
    sends++;
    return { messageId: "sent" };
  });
  store.writeDelivery = async () => { throw new Error("storage failure"); };
  const run = {
    id: "run", jobId: job.id, idempotencyKey: job.id, scheduledAt: job.nextRunAt,
    startedAt: job.nextRunAt, status: "running" as const, contextAttached: false,
  };
  assert.ok(await store.claimRun(run));
  await assert.rejects(runner.execute(job, run), /storage failure/);
  assert.equal(sends, 1);
  assert.equal((await store.readRun("run"))?.status, "completed");
  await assert.rejects(service.result({ runId: "run" }, { ...source, platform: "dingtalk" }), /无权读取/);
});

test("定时任务变更共用参数约束，拒绝未知动作、缺少任务 ID 或附加参数", () => {
  const tools = scheduledTools(new ScheduledJobService(scheduledStore()), () => {
    throw new Error("校验参数无需读取会话");
  });
  const schema = tools.find((tool) => tool.name === "scheduled_task")!.parameters;
  for (const action of ["pause", "resume", "delete", "run_now"]) {
    assert.ok(Value.Check(schema, { action, jobId: "job" }));
    assert.ok(!Value.Check(schema, { action }));
    assert.ok(!Value.Check(schema, { action, jobId: "job", extra: 1 }));
  }
  assert.ok(!Value.Check(schema, { action: "unknown", jobId: "job" }));
});

test("同条消息并发创建和立即执行只写一次，新消息和不同计划独立执行", async () => {
  const store = scheduledStore();
  const jobs = new ScheduledJobService(store);
  const current = { platform: "wecom" as const, messageId: "m1", chatId: "c", chatType: "group", scope: "g", senderOpenId: "u" };
  const tool = scheduledTools(jobs, () => current)[0]!;
  const params = { action: "create", name: "提醒", instruction: "提醒一次", schedule: { kind: "after", delaySeconds: 40 } };
  const [first, second] = await Promise.all([
    tool.execute("1", params),
    tool.execute("2", { ...params, schedule: '{"delaySeconds":40,"kind":"after"}' }),
  ]);
  assert.deepEqual(first.details, second.details);
  assert.equal((await jobs.list(current)).length, 1);
  await assert.rejects(tool.execute("3", { ...params, instruction: "其他内容" }), /未追加/);
  const run = { action: "run_now", jobId: (await jobs.list(current))[0]!.id };
  const mutate = jobs.mutate.bind(jobs);
  let count = 0;
  jobs.mutate = (...args) => { count++; return mutate(...args); };
  await Promise.all([tool.execute("4", run), tool.execute("5", run)]);
  assert.equal(count, 1);
  await tool.execute("6", { ...params, schedule: { kind: "after", delaySeconds: 80 } });
  current.messageId = "m2";
  await tool.execute("7", params);
  assert.equal((await jobs.list(current)).length, 3);
});

test("定时命令限定会话和创建者，拒绝模糊名称，允许按 ID 操作重名任务", async () => {
  const jobs = new ScheduledJobService(scheduledStore());
  const source = { platform: "wecom" as const, messageId: "m", chatId: "g", scope: "g", chatType: "group", senderOpenId: "a" };
  const params = { name: "巡检", instruction: "检查", schedule: { kind: "after" as const, delaySeconds: 300 } };
  const job = await jobs.create(params, source);
  const run = (command: string) => scheduledCommand(jobs, source, "/tasks " + command);
  assert.match(await run("list"), /巡检/);
  assert.match(await run("pause 巡检"), /已暂停/);
  assert.match(await run("resume 巡检"), /已恢复/);
  assert.match(await run("run_now 巡检"), /已安排/);
  assert.match(await scheduledCommand(jobs, { ...source, senderOpenId: "b" }, "/tasks delete 巡检"), /自己/);
  assert.match(await scheduledCommand(jobs, { ...source, scope: "b" }, "/tasks delete " + job.id), /没有匹配/);
  await jobs.create(params, source);
  assert.match(await run("delete 巡检"), /重复/);
  assert.match(await run("delete " + job.id), /已删除/);
  assert.equal((await jobs.list(source)).length, 1);
});
