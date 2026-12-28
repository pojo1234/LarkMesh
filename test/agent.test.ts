import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { conversationStore } from "./support/stores.js";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@earendil-works/pi-coding-agent";
import { analyzePdf } from "../packages/core/src/agent/pdf.js";
import { PiAgent } from "../packages/core/src/agent/pi.js";
import type { AgentTurnRequest } from "../packages/core/src/agent/runtime.js";
import { initDataPaths } from "../packages/core/src/storage.js";

test("steers an active scope and returns one merged answer", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-agent-steer-"));
  let listener: ((event: AgentSessionEvent) => void) | undefined;
  let finishInitial!: () => void;
  let streaming = false;
  let disposed = false;
  const prompts: Array<{ text: string; options?: PromptOptions }> = [];
  const initialDone = new Promise<void>((resolve) => { finishInitial = resolve; });
  const session = {
    get isStreaming() { return streaming; },
    sessionId: "session-1",
    sessionFile: "/sessions/session-1.jsonl",
    subscribe(next: (event: AgentSessionEvent) => void) {
      listener = next;
      return () => { listener = undefined; };
    },
    async prompt(text: string, options?: PromptOptions) {
      prompts.push({ text, options });
      if (options?.streamingBehavior === "steer") return;
      await initialDone;
      streaming = false;
    },
    getLastAssistantText() { return "回答二"; },
    dispose() { disposed = true; },
  } as unknown as AgentSession;

  try {
    const paths = await initDataPaths(root);
    const agent = new PiAgent({
      enabled: true,
      provider: "test",
      modelId: "test-model",
      baseUrl: "http://localhost",
      api: "openai-responses",
      apiKey: "test-key",
      thinkingLevel: "off",
      vision: false,
    }, paths, join(root, "skills"), conversationStore(), () => [], "测试提示词");
    const patchable = agent as unknown as {
      createTurnSession(active: unknown): Promise<AgentSession>;
    };
    patchable.createTurnSession = async () => session;
    const request = (messageId: string, prompt: string): AgentTurnRequest => ({
      scopeId: "scope-1",
      prompt,
      source: {
        platform: "feishu",
        messageId,
        chatId: "chat-1",
        chatType: "group",
        scope: "group:chat-1",
      },
    });

    const first = agent.run(request("m1", "问题一"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(agent.trySteer(request("m2", "问题二")), undefined);
    streaming = true;
    const second = agent.trySteer(request("m2", "问题二"));
    assert.ok(second);
    listener?.({ type: "agent_start" });
    await new Promise<void>((resolve) => setImmediate(resolve));

    assert.equal(prompts[1]?.options?.streamingBehavior, "steer");
    listener?.({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "回答一" }] },
    } as AgentSessionEvent);
    listener?.({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: "回答二" }] },
    } as AgentSessionEvent);
    finishInitial();

    const [firstTurn, secondTurn] = await Promise.all([first, second]);
    assert.equal(firstTurn.text, "回答一\n\n回答二");
    assert.notEqual(firstTurn.shouldReply, false);
    assert.equal(secondTurn.shouldReply, false);
    assert.equal(disposed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("临时 PDF 会话按协议追加文件，异常时也释放资源", async () => {
  const pdf = Buffer.from("%PDF");
  const file = { filename: "attachment.pdf", file_data: "data:application/pdf;base64,JVBERg==" };
  for (const [api, expected] of [
    ["openai-responses", { type: "input_file", ...file }],
    ["openai-completions", { type: "file", file }],
    ["anthropic-messages", { type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERg==" } }],
    ["unsupported", undefined],
  ] as const) {
    let disposed = false;
    const user = { role: "user", content: "问题" as unknown };
    const payload = { [api === "openai-responses" ? "input" : "messages"]: [user] };
    const agent = { onPayload: async (_body: unknown, _model: unknown) => payload };
    const session = {
      agent,
      /** 模拟 SDK 序列化后再调用请求处理器。 */
      async prompt() { await agent.onPayload({}, { api }); },
      /** 返回固定的识别结果。 */
      getLastAssistantText() { return "文件内容"; },
      /** 记录会话释放。 */
      dispose() { disposed = true; },
    } as unknown as AgentSession;
    const result = analyzePdf(session, pdf, "问题");
    if (expected) {
      assert.equal(await result, "文件内容");
      assert.ok(Array.isArray(user.content));
      assert.deepEqual(user.content[1], expected);
    } else {
      await assert.rejects(result, /不支持 PDF/);
    }
    assert.equal(disposed, true);
  }
});

test("定时任务连续三轮重复 list 会中止，调用 ID 和同批重复不影响判断", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-agent-loop-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = new PiAgent({
    enabled: true, provider: "test", modelId: "test", baseUrl: "http://localhost",
    api: "openai-responses", apiKey: "test", thinkingLevel: "off", vision: false,
  }, await initDataPaths(root), root, conversationStore(), () => [], "test");
  let emit!: (event: AgentSessionEvent) => void;
  let stopped = false;
  const session = {
    sessionId: "session",
    subscribe(listener: typeof emit) { emit = listener; return () => {}; },
    async prompt() {
      for (let i = 0; i < 3; i++) {
        assert.equal(stopped, false);
        const content = [1, 2].map((n) => ({
          type: "toolCall", id: i + "-" + n, name: "scheduled_task", arguments: { action: "list" },
        }));
        emit({ type: "turn_end", message: { role: "assistant", content }, toolResults: [] } as unknown as AgentSessionEvent);
      }
    },
    async abort() { stopped = true; },
    dispose() {},
  };
  Object.assign(agent, { createTurnSession: async () => session });
  const answer = await agent.run({ scopeId: "g", prompt: "列出任务", source: {
    platform: "wecom", messageId: "msg", chatId: "group", chatType: "group", scope: "g",
  } });
  assert.ok(stopped);
  assert.match(answer.text, /重复调用/);
});
