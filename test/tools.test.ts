import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentTurnRequest } from "../src/agent/runtime.js";
import { MemoryStore } from "../src/memory/store.js";
import { ScheduledJobService } from "../src/scheduled/service.js";
import { ScheduledStore } from "../src/scheduled/store.js";
import { initDataPaths } from "../src/storage.js";
import { createToolFactory } from "../src/tools/index.js";

test("assembles tools by turn capability and reads the latest steer source", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-tool-factory-"));
  try {
    const paths = await initDataPaths(root);
    const memory = new MemoryStore(paths.memory, paths.longTermMemory);
    const factory = createToolFactory(memory, new ScheduledJobService(new ScheduledStore(paths)), []);
    let current: AgentTurnRequest = {
      scopeId: "group:oc_group", channelPlatform: "feishu" as const, prompt: "初始问题",
      source: { platform: "feishu", chatId: "oc_group", chatType: "group", scope: "group:oc_group", messageId: "om_initial", senderOpenId: "ou_owner" },
    };
    assert.deepEqual(factory(() => current).map((tool) => tool.name), [
      "memory_write", "memory_search", "scheduled_task", "scheduled_result",
    ]);
    current = { ...current, allowScheduling: false, history: async () => ({ messages: [], hasMore: false }) };
    const tools = factory(() => current);
    assert.deepEqual(tools.map((tool) => tool.name), ["memory_write", "memory_search", "conversation_history"]);
    const [writeMemory, , readHistory] = tools;
    assert.ok(writeMemory && readHistory);

    // 工具只创建一次；追问之后执行时，必须读取最新来源与历史读取器。
    let requestedLimit = 0;
    current = {
      ...current, source: { ...current.source, messageId: "om_steer" },
      history: async (request) => {
        requestedLimit = request.limit;
        return { messages: [], hasMore: true, pageToken: "next-page" };
      },
    };
    await writeMemory.execute("remember", { kind: "durable", title: "核销规则", content: "核销失败应先检查门店权限" });
    const remembered = await memory.search("核销规则");
    assert.equal(remembered[0]?.sources[0]?.messageId, "om_steer");
    const history = await readHistory.execute("history", { limit: 7 });
    assert.equal(requestedLimit, 7);
    assert.match(history.content[0]?.text ?? "", /next-page/);
    current = { ...current, history: undefined };
    await assert.rejects(readHistory.execute("history", {}), /不支持读取历史消息/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
