import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentSession, AgentSessionEvent, PromptOptions } from "@earendil-works/pi-coding-agent";
import { PiAgent } from "../src/agent/pi.js";
import type { AgentTurnRequest } from "../src/agent/runtime.js";
import { ConversationStore } from "../src/conversation/repository.js";
import { initDataPaths } from "../src/storage.js";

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
    }, paths, join(root, "skills"), new ConversationStore(paths), () => [], "测试提示词");
    const patchable = agent as unknown as {
      createTurnSession(active: unknown): Promise<AgentSession>;
    };
    patchable.createTurnSession = async () => session;
    const request = (messageId: string, prompt: string): AgentTurnRequest => ({
      scopeId: "scope-1",
      channelPlatform: "feishu" as const,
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
    const second = agent.run(request("m2", "问题二"));
    streaming = true;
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
    assert.equal(firstTurn.shouldReply, true);
    assert.equal(secondTurn.shouldReply, false);
    assert.equal(disposed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
