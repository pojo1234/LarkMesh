import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryStore } from "../packages/core/src/memory/store.js";

test("松雀识别混排的新旧记忆，保留正文、来源和旧 ID 并拒绝标记注入", async t => {
  const dir = await mkdtemp(join(tmpdir(), "dofinch-upgrade-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "MEMORY.md");
  const store = new MemoryStore(dir, path);
  const source = { platform: "feishu" as const, chatId: "chat", chatType: "group", scope: "group:chat", messageId: "one" };
  const first = await store.remember({ kind: "durable", body: "旧版记忆", source });
  const original = await readFile(path, "utf8");
  assert.match(original, /<!-- dofinch-memory/);
  await writeFile(path, original.replaceAll("dofinch-memory", "larkmesh-memory"));
  await store.remember({ kind: "durable", body: "新版记忆", source });
  const old = (await store.search("旧版"))[0]!;
  assert.equal(old.id, first.document.id);
  assert.deepEqual(old.sources, [source]);
  assert.match(await readFile(path, "utf8"), /<!-- larkmesh-memory/);
  for (const marker of ["<!-- larkmesh-memory", "<!-- /dofinch-memory -->"]) {
    await assert.rejects(store.remember({ kind: "durable", body: marker, source }), /保留标记/);
    await assert.rejects(store.change(old.id, "edit", marker), /无效/);
  }
  await store.change(old.id, "edit", "升级后的记忆");
  assert.deepEqual((await store.list()).map(m => m.body), ["升级后的记忆", "新版记忆"]);
  assert.doesNotMatch(await readFile(path, "utf8"), /<!-- larkmesh-memory/);
});

test("persists and searches shared Markdown memory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dofinch-memory-"));
  try {
    await mkdir(join(dir, "memory"));
    const store = new MemoryStore(join(dir, "memory"), join(dir, "MEMORY.md"));
    const source = {
      platform: "feishu" as const,
      messageId: "om_1",
      chatId: "oc_1",
      chatType: "group",
      scope: "group:oc_1",
      occurredAt: "1796541600000",
    };
    const saved = await store.remember({
      body: "商家 A 的退款周期是 7 天",
      kind: "durable",
      source,
    });
    const results = await store.search("退款周期是多少");
    assert.equal(results[0]?.id, saved.document.id);
    assert.match(results[0]?.body ?? "", /7 天/);
    assert.match(await readFile(join(dir, "MEMORY.md"), "utf8"), /共享业务知识/);

    const duplicate = await store.remember({
      body: "商家 A 的退款周期是 7 天",
      kind: "durable",
      source: { ...source, messageId: "om_2", scope: "topic:oc_2:omt_1" },
    });
    assert.equal(duplicate.created, false);
    assert.equal(duplicate.document.sources.length, 2);
    for (const scope of ["dingtalk:bot:group:a", "dingtalk:bot:group:b", "dingtalk:bot:group:a"]) {
      await store.remember({ body: saved.document.body, kind: "durable", source: { ...source, platform: "dingtalk", scope } });
    }
    assert.equal((await store.search("退款周期"))[0]?.sources.length, 4);

    await store.remember({
      body: "今天正在排查商家退款页面错误",
      kind: "daily",
      source,
    });
    assert.match(await readFile(join(dir, "memory", "2026-12-06.md"), "utf8"), /退款页面错误/);

    const promoted = await store.remember({
      body: "今天正在排查商家退款页面错误",
      kind: "durable",
      source: { ...source, messageId: "om_3" },
    });
    assert.equal(promoted.document.kind, "durable");
    assert.match(await readFile(join(dir, "MEMORY.md"), "utf8"), /退款页面错误/);
    assert.doesNotMatch(await readFile(join(dir, "memory", "2026-12-06.md"), "utf8"), /退款页面错误/);

    await assert.rejects(
      store.remember({ body: "API_KEY: sk-test-secret", kind: "durable", source }),
      /凭据或验证码/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("并发写入同一条共享记忆合并来源，失败的输入不会阻塞后续写入", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dofinch-memory-queue-"));
  try {
    const store = new MemoryStore(dir, join(dir, "MEMORY.md"));
    const source = {
      platform: "wecom" as const, chatId: "group", chatType: "group", scope: "wecom:bot:group:group",
    };
    const writes = ["", "并发写入的业务规则", "并发写入的业务规则"].map((body, index) =>
      store.remember({ body, kind: "durable", source: { ...source, messageId: String(index) } }));
    const results = await Promise.allSettled(writes);
    assert.deepEqual(results.map((item) => item.status), ["rejected", "fulfilled", "fulfilled"]);
    const saved = await store.search("业务规则");
    assert.equal(saved.length, 1);
    assert.deepEqual(saved[0]?.sources.map((item) => item.messageId), ["1", "2"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("共享记忆按不同检索词命中数排序，更新和晋升保留手写内容", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dofinch-memory-block-"));
  try {
    const store = new MemoryStore(dir, join(dir, "MEMORY.md"));
    const source = { platform: "feishu" as const, chatId: "c", chatType: "group", scope: "group:c",
      messageId: "one", occurredAt: "2026-12-06T12:00:00Z" };
    const path = join(dir, "2026-12-06.md");
    await writeFile(path, "# 手工备注\n");
    const first = await store.remember({ body: "Invoice REFUND", kind: "daily", source });
    await store.remember({ body: "Invoice only", kind: "daily", source });
    await store.remember({ body: "invoice  refund", kind: "daily", source: { ...source, messageId: "two" } });
    const hits = await store.search("invoice invoice refund");
    assert.equal(hits.length, 2);
    assert.equal(hits[0]?.id, first.document.id);
    assert.equal(hits[0]?.sources.length, 2);
    await store.remember({ body: "Invoice REFUND", kind: "durable", source });
    const remaining = await readFile(path, "utf8");
    assert.match(remaining, /手工备注/);
    assert.match(remaining, /Invoice only/);
    assert.doesNotMatch(remaining, /Invoice REFUND/);
    assert.equal((await store.search("")).length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
