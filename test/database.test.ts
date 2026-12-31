import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createDatabase } from "../packages/database/src/postgres.js";
import { verifyDatabase, openDatabase } from "../packages/database/src/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PostgresConversationStore } from "../packages/core/src/conversation/repository.js";
import { PostgresEventClaimStore } from "../packages/core/src/conversation/claims.js";
import { PostgresScheduledStore } from "../packages/core/src/scheduled/store.js";
import { ScheduledJobService } from "../packages/core/src/scheduled/service.js";

test("defaults to verified TLS and permits explicit local development without TLS", async () => {
  const secure = createDatabase("postgresql://localhost/test");
  const local = createDatabase("postgresql://localhost/test", "disable");
  assert.deepEqual(secure.options.ssl, { rejectUnauthorized: true });
  assert.equal(local.options.ssl, false);
  await Promise.all([secure.end(), local.end()]);
});

for (const driver of ["postgres", "pglite"] as const) test(driver + " stores preserve bindings, event claims and scheduled tasks", {
  skip: driver === "postgres" && !process.env.TEST_DATABASE_URL,
}, async t => {
  // 仅连接显式配置的测试库，绝不从开发者的 DATABASE_URL 读取业务数据。
  const dataDir = await mkdtemp(join(tmpdir(), "dofinch-db-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const pool = await openDatabase(driver === "postgres"
    ? { databaseDriver: driver, databaseUrl: process.env.TEST_DATABASE_URL!, databaseSslMode: "disable", dataDir }
    : { databaseDriver: driver, dataDir });
  const scope = `test:${randomUUID()}`;
  const key = randomUUID();
  let jobId: string | undefined;
  try {
    await verifyDatabase(pool);
    const conversations = new PostgresConversationStore(pool);
    const [initial, concurrent] = await Promise.all([conversations.ensureBinding(scope), conversations.ensureBinding(scope)]);
    assert.deepEqual(concurrent, initial);
    assert.deepEqual(await conversations.ensureBinding(scope), initial);
    assert.equal((await conversations.resetBinding(scope)).generation, 1);
    await conversations.writeBinding({ ...initial, sessionId: "stale", sessionFile: "/stale.jsonl" });
    const reset = await conversations.readBinding(scope);
    assert.equal(reset?.generation, 1);
    assert.equal(reset?.sessionFile, undefined);
    const events = new PostgresEventClaimStore(pool);
    assert.equal(await events.claim(key, "message"), true);
    assert.equal(await events.claim(key, "message"), false);
    await events.release(key, new Error("retry"));
    assert.equal(await events.claim(key, "message"), true);
    await events.complete(key);
    assert.equal(await events.claim(key, "message"), false);
    const store = new PostgresScheduledStore(pool);
    const service = new ScheduledJobService(store);
    const source = { platform: "feishu" as const, messageId: key, chatId: scope, chatType: "p2p", scope, senderOpenId: "test-owner" };
    const job = await service.create({ name: "Integration test", instruction: "Do not send messages", schedule: { kind: "after", delaySeconds: 60 } }, source);
    jobId = job.id;
    await assert.rejects(store.insertJob({ ...job, instruction: "duplicate" }), { code: "23505" });
    assert.equal((await store.readJob(jobId))?.instruction, job.instruction);
    assert.deepEqual((await service.list(source)).map((item) => item.id), [jobId]);
    assert.deepEqual(await service.list({ ...source, platform: "wecom" }), []);
    assert.deepEqual(await service.list({ ...source, scope: scope + ":other" }), []);
    const due = new Date(job.nextRunAt);
    assert.ok(!(await store.listJobs(new Date(due.valueOf() - 1))).some((item) => item.id === jobId));
    assert.ok((await store.listJobs(due)).some((item) => item.id === jobId));
    const runId = randomUUID();
    const run = {
      id: runId, jobId, scheduledAt: job.nextRunAt, idempotencyKey: key,
      status: "running" as const, startedAt: new Date().toISOString(), contextAttached: false,
    };
    await assert.rejects(store.updateRun(run), /运行记录不存在/);
    assert.equal(await store.readRun(runId), undefined);
    // 插入运行记录失败时同一条语句中的计划推进也必须回滚。
    await assert.rejects(store.claimRun({ ...run, idempotencyKey: "x".repeat(301) }), { code: "22001" });
    assert.equal((await store.readJob(jobId))?.enabled, true);
    assert.equal(await store.readRun(runId), undefined);
    const claims = await Promise.all([store.claimRun(run), store.claimRun(run)]);
    assert.deepEqual(claims.sort(), [false, true]);
    assert.equal((await store.readJob(jobId))?.enabled, false);
    assert.equal(await store.claimRun({ ...run, id: randomUUID() }), false);
    await store.writeDelivery({ channel: "feishu", runId, messageIds: [key, key + "-2"], scope, deliveredAt: job.nextRunAt });
    await store.updateRun({ ...run, status: "completed", result: "done", completedAt: job.nextRunAt, contextAttached: true });
    const saved = await store.readRun(runId);
    assert.equal(saved?.result, "done");
    assert.equal(saved?.contextAttached, true);
    assert.equal(saved?.deliveredMessageId, key);
    assert.equal((await store.readDeliveredRun("feishu", key))?.id, runId);
    assert.equal((await store.readDeliveredRun("feishu", key + "-2", scope))?.result, "done");
    assert.equal(await store.readDeliveredRun("feishu", key, scope + "-other"), undefined);
    assert.equal(await store.readDeliveredRun("dingtalk", key), undefined);
    await service.mutate("pause", jobId, source);
    assert.ok(!(await store.listJobs(due)).some((item) => item.id === jobId));
    assert.equal((await store.readJob(jobId))?.enabled, false);
    assert.equal((await service.list(source))[0]?.enabled, false);
    await service.mutate("delete", jobId, source);
    assert.deepEqual(await service.list(source), []);
  } finally {
    if (jobId) await pool.query("DELETE FROM larkmesh.automation_run WHERE job_id = $1", [jobId]);
    if (jobId) await pool.query("DELETE FROM larkmesh.automation_job WHERE id = $1", [jobId]);
    await pool.query("DELETE FROM larkmesh.feishu_event_claim WHERE claim_key = $1", [key]);
    await pool.query("DELETE FROM larkmesh.conversation_binding WHERE scope = $1", [scope]);
    await pool.end();
  }
});
