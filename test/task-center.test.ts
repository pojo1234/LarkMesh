import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { Notifications } from "../packages/core/src/admin/notifications.js";
import { TaskCenter } from "../packages/core/src/admin/task-center.js";
import { WebChat, webSource } from "../packages/core/src/admin/web-chat.js";
import { PostgresConversationStore } from "../packages/core/src/conversation/repository.js";
import { ScheduledTaskRunner, ScheduledTaskScheduler } from "../packages/core/src/scheduled/scheduler.js";
import { ScheduledJobService } from "../packages/core/src/scheduled/service.js";
import { PostgresScheduledStore } from "../packages/core/src/scheduled/store.js";
import type { ScheduledJob, ScheduledRun } from "../packages/core/src/scheduled/types.js";
import { openDatabase } from "../packages/database/src/index.js";

const version = ({ id, updatedAt }: ScheduledJob) => ({ id, updatedAt });
const fields = {
  name: "日报",
  instruction: "列出今天的工作",
  enabled: true,
  schedule: { kind: "every" as const, intervalMinutes: 60 },
};

test("task center preserves targets and retries a failed run independently of its schedule", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "dofinch-tasks-"));
  const db = await openDatabase({ databaseDriver: "pglite", dataDir });
  t.after(async () => {
    await db.end();
    await rm(dataDir, { recursive: true, force: true });
  });
  const store = new PostgresScheduledStore(db);
  const service = new ScheduledJobService(store);
  const web = new WebChat(
    join(dataDir, "threads"),
    new PostgresConversationStore(db),
    () => {},
    new Notifications(join(dataDir, "notifications.json")),
  );
  await web.load();
  const actions: string[] = [];
  const tasks = new TaskCenter(store, service, web, (event) => actions.push(event.operation));
  const call = async (action: string, data: Record<string, unknown>) =>
    (await tasks.request({ action, ...data })) as ScheduledJob;

  await t.test("validates previews before creating a conversation and blocks forged targets", async () => {
    const cron = { kind: "cron", expression: "0 9 * * 1-5", timezone: "Asia/Shanghai" };
    const dates = (await tasks.request({ action: "preview", schedule: cron })) as string[];
    assert.equal(dates.length, 3);
    assert.ok(dates.every((d) => d.endsWith("T01:00:00.000Z")));
    await assert.rejects(call("preview", { schedule: { ...cron, timezone: "Invalid/Timezone" } }));
    await assert.rejects(call("create", { ...fields, schedule: { kind: "at", at: "2020-01-01T00:00:00Z" } }));
    await assert.rejects(call("create", { ...fields, delivery: { channel: "feishu" } }));
    await assert.rejects(call("create", { ...fields, threadId: randomUUID() }));
    assert.deepEqual(web.list(), []);
  });
  const first = await call("create", fields);
  const threadId = first.delivery.chatId;
  assert.deepEqual(first.delivery, { channel: "web", chatId: threadId, scope: "web:" + threadId });
  assert.deepEqual(await tasks.request({ action: "targets" }), [{ id: threadId, title: fields.name }]);
  const second = await call("create", { ...fields, threadId, enabled: false });
  assert.deepEqual(second.delivery, first.delivery);
  assert.equal(web.list().length, 1);
  assert.equal(second.enabled, false);
  const other = webSource(randomUUID());
  await assert.rejects(service.mutate("resume", second.id, other), /只能操作/);

  await t.test("IM copy and edit preserve the originating account and conversation", async () => {
    const im = await service.create(fields, {
      platform: "feishu",
      messageId: randomUUID(),
      chatId: "group",
      scope: "topic:group:msg",
      chatType: "group",
      senderOpenId: "owner",
      threadId: "topic",
    });
    const original = (await store.readJob(im.id))!;
    for (const action of ["edit", "copy"]) {
      await assert.rejects(call(action, { ...version(original), ...fields, threadId }));
      await assert.rejects(call(action, { ...version(original), ...fields, creatorOpenId: "other" }));
    }
    const copy = await call("copy", { ...version(original), ...fields, name: "副本" });
    assert.notEqual(copy.id, original.id);
    assert.deepEqual(copy.delivery, original.delivery);
    assert.equal(copy.creatorOpenId, original.creatorOpenId);
    const edited = await call("edit", { ...version(original), ...fields, instruction: "新指令", enabled: false });
    assert.equal(edited.instruction, "新指令");
    assert.equal(edited.enabled, false);
    assert.deepEqual(edited.delivery, original.delivery);
    assert.notEqual(edited.updatedAt, original.updatedAt);
    await assert.rejects(tasks.action(original, "resume"), /已经改变/);
    await assert.rejects(call("edit", { ...version(original), ...fields }), /已经改变/);
    const resumed = await call("resume", version(edited));
    assert.equal(resumed.enabled, true);
    assert.equal((await tasks.action(resumed, "pause")).enabled, false);
  });

  await t.test("failed runs are single-use and retry honors permissions without changing the schedule", async () => {
    const job = await call("run_now", version(second));
    const run: ScheduledRun = {
      id: randomUUID(),
      jobId: job.id,
      scheduledAt: job.nextRunAt,
      idempotencyKey: randomUUID(),
      status: "running",
      startedAt: new Date(Date.now() - 1000).toISOString(),
      contextAttached: false,
    };
    const next = new Date(Date.now() + 60000);
    assert.equal(await store.claimRun(run, next, second.updatedAt), false);
    assert.equal(await store.claimRun(run, next, job.updatedAt), true);
    const current = (await store.readJob(job.id))!;
    const paused = await call("pause", version(current));
    const retry = () => call("retry", { ...version(paused), runId: run.id });
    await store.updateRun({ ...run, status: "failed", error: "token=private", completedAt: new Date().toISOString() });
    await assert.rejects(service.result({ runId: run.id }, other), /无权读取/);
    let allowed = false;
    let generated = 0;
    const runner = new ScheduledTaskRunner(
      store,
      {
        async run() {
          generated++;
          return { text: "今日工作记录" };
        },
      },
      (target, message) => web.deliver(target.chatId, message.text),
      (source) => web.exists(source.chatId, source.scope),
    );
    const scheduler = new ScheduledTaskScheduler(store, runner, 60_000, () => allowed);
    tasks.scheduler = scheduler;
    await assert.rejects(retry(), /无法重试/);
    scheduler.start();
    try {
      await assert.rejects(retry(), /无法重试/);
      allowed = true;
      await assert.rejects(call("retry", { ...version(first), runId: run.id }), /无法重试/);
      const attempts = await Promise.allSettled([retry(), retry()]);
      assert.deepEqual(
        attempts.map((r) => r.status),
        ["fulfilled", "rejected"],
      );
      await assert.rejects(call("retry", { ...version(paused), runId: run.id.toUpperCase() }), /无法重试/);
    } finally {
      await scheduler.stop();
    }
    assert.equal(generated, 1);
    assert.deepEqual(await store.readJob(job.id), paused);
    const history = (await tasks.request({ action: "timeline", id: job.id })) as Array<Record<string, unknown>>;
    assert.equal(history.length, 2);
    assert.equal(history[0]!.retryOf, run.id);
    assert.equal(history[0]!.status, "completed");
    assert.equal(history[0]!.deliveries, 1);
    assert.equal(history[1]!.retried, true);
    assert.ok(!JSON.stringify(history).includes("private"));
    assert.ok(!JSON.stringify(history).includes("今日工作记录"));
    assert.equal(web.list()[0]?.turns.at(-1)?.answer, "今日工作记录");
  });

  await t.test("removing a conversation pauses attached jobs and invalidates obsolete actions", async () => {
    const busy = t.mock.method(web, "isRunning", () => true);
    await assert.rejects(tasks.deleteThread(threadId), /执行/);
    assert.equal((await store.readJob(first.id))?.enabled, true);
    busy.mock.restore();
    await tasks.deleteThread(threadId);
    assert.equal(web.list().length, 0);
    const paused = (await store.readJob(first.id))!;
    assert.equal(paused.enabled, false);
    await assert.rejects(call("resume", version(paused)), /原会话已移除/);
    await assert.rejects(tasks.action(paused, "run_now"), /原会话已移除/);
    await assert.rejects(call("copy", { ...version(paused), ...fields }), /原会话已移除/);
    assert.ok(actions.includes("task_copy"));
    assert.equal(actions.filter((a) => a === "task_retry").length, 1);
  });
});
