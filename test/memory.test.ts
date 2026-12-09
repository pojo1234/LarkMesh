import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryStore } from "../src/memory/store.js";

test("persists and searches shared Markdown memory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "larkmesh-memory-"));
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
