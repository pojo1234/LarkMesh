import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createDatabase, verifyDatabase } from "../src/database.js";
import { PostgresConversationStore } from "../src/conversation/repository.js";
import { PostgresEventClaimStore } from "../src/conversation/claims.js";
import { PostgresScheduledStore } from "../src/scheduled/store.js";
import { ScheduledJobService } from "../src/scheduled/service.js";

test("defaults to verified TLS and permits explicit local development without TLS", async () => {
  const secure = createDatabase("postgresql://localhost/test");
  const local = createDatabase("postgresql://localhost/test", "disable");
  assert.deepEqual(secure.options.ssl, { rejectUnauthorized: true });
  assert.equal(local.options.ssl, false);
  await Promise.all([secure.end(), local.end()]);
});

test("PostgreSQL stores preserve bindings, event claims and scheduled tasks", {
  skip: !process.env.TEST_DATABASE_URL,
}, async () => {
  // 仅连接显式配置的测试库，绝不从开发者的 DATABASE_URL 读取业务数据。
  const pool = createDatabase(process.env.TEST_DATABASE_URL!, "disable");
  const scope = `test:${randomUUID()}`;
  const key = randomUUID();
  let jobId: string | undefined;
  try {
    await verifyDatabase(pool);
    const conversations = new PostgresConversationStore(pool);
    const initial = await conversations.ensureBinding(scope);
    assert.equal((await conversations.ensureBinding(scope)).sessionId, initial.sessionId);
    assert.equal((await conversations.resetBinding(scope)).generation, 1);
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
    assert.equal((await store.readJob(jobId))?.instruction, job.instruction);
    await service.mutate("pause", jobId, source);
    assert.equal((await store.readJob(jobId))?.enabled, false);
  } finally {
    if (jobId) await pool.query("DELETE FROM larkmesh.automation_job WHERE id = $1", [jobId]);
    await pool.query("DELETE FROM larkmesh.feishu_event_claim WHERE claim_key = $1", [key]);
    await pool.query("DELETE FROM larkmesh.conversation_binding WHERE scope = $1", [scope]);
    await pool.end();
  }
});
