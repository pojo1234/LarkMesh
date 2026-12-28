import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scheduledStore } from "./support/stores.js";
import type { AgentTurnRequest } from "../packages/core/src/agent/runtime.js";
import { MemoryStore } from "../packages/core/src/memory/store.js";
import { ScheduledJobService } from "../packages/core/src/scheduled/service.js";
import { initDataPaths } from "../packages/core/src/storage.js";
import { SelectionRequests } from "../packages/core/src/interaction/selection.js";
import { toolResult } from "../packages/core/src/tools/tool.js";
import { createToolFactory } from "../packages/core/src/tools/index.js";

test("工具结果只序列化一次，并按序列化后的长度限制输出", () => {
  let count = 0;
  const value = {
    /** 统计实际序列化次数，避免长度校验与文本生成重复处理大对象。 */
    toJSON() { count++; return "ok"; },
  };
  assert.match(toolResult(value, 4).content[0]!.text, /"ok"/);
  assert.equal(count, 1);
  assert.throws(() => toolResult(value, 3), /读取结果过大/);
});

test("assembles tools by turn capability and reads the latest steer source", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-tool-factory-"));
  try {
    const paths = await initDataPaths(root);
    const memory = new MemoryStore(paths.memory, paths.longTermMemory);
    const sent: string[] = [];
    let channel = {
      createTools: () => [],
      /** 只收集发送的内容，避免向真实渠道投递。 */
      async sendFile(_source: unknown, _kind: string, _name: string, data: Buffer) { sent.push(data.toString()); },
    };
    const factory = createToolFactory({
      memory, selections: new SelectionRequests(),
      jobs: new ScheduledJobService(scheduledStore()),
      gateway: () => channel,
    });
    let current: AgentTurnRequest = {
      scopeId: "group:oc_group", prompt: "初始问题",
      source: { platform: "feishu", chatId: "oc_group", chatType: "group", scope: "group:oc_group", messageId: "om_initial", senderOpenId: "ou_owner" },
    };
    assert.deepEqual(factory(() => current, root).map((tool) => tool.name), [
      "memory_write", "memory_search", "scheduled_task", "scheduled_result", "send_attachment",
    ]);
    const workspace = join(paths.workspaces, "current");
    await mkdir(workspace, { recursive: true });
    await writeFile(join(paths.workspaces, "report.txt"), "parent");
    await writeFile(join(workspace, "report.txt"), "current");
    const attachment = factory(() => current, workspace).find((tool) => tool.name === "send_attachment")!;
    await Promise.all(["report.txt", "./report.txt"].map((path) => attachment.execute("send", { path, kind: "file" })));
    await assert.rejects(attachment.execute("send", { path: "../report.txt", kind: "file" }), /超出/);
    assert.deepEqual(sent, ["current"]);
    const pdf = factory(() => current, root, { root }).find((tool) => tool.name === "read_pdf");
    assert.ok(pdf);
    const unsupported = await pdf.execute("pdf", { path: "hidden.pdf", question: "分析" });
    assert.match(unsupported.content[0]!.text, /不支持 PDF/);
    current = { ...current, scheduled: true, history: async () => ({ messages: [], hasMore: false }) };
    const tools = factory(() => current, root, { root });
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
    const remembered = await memory.search("核销规则", 8, current.source);
    assert.equal(remembered[0]?.sources[0]?.messageId, "om_steer");
    const history = await readHistory.execute("history", { limit: 7 });
    assert.equal(requestedLimit, 7);
    assert.match(history.content[0]?.text ?? "", /next-page/);
    current = { ...current, history: undefined };
    await assert.rejects(readHistory.execute("history", {}), /不支持读取历史消息/);
    channel = { ...channel };
    await assert.rejects(attachment.execute("send", { path: "report.txt", kind: "file" }), /连接已变更/);
    await assert.rejects(readHistory.execute("history", {}), /连接已变更/);
    assert.deepEqual(sent, ["current"]);
    assert.throws(() => factory(() => ({ ...current, isCurrent: () => false }), root), /连接已变更/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
