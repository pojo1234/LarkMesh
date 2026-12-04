import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MemoryStore } from "../src/memory.js";

test("persists and searches shared Markdown memory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "xiaoben-memory-"));
  try {
    const store = new MemoryStore(dir);
    const saved = await store.remember("商家 A 的退款周期是 7 天", "om_1");
    const results = await store.search("退款周期是多少");
    assert.equal(results[0]?.id, saved.id);
    assert.match(results[0]?.body ?? "", /7 天/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
