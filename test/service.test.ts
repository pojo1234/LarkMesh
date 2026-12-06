import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AgentRuntime } from "../src/agent.js";
import { ConversationStore } from "../src/conversation.js";
import type { IncomingMessage } from "../src/feishu.js";
import { MessageService } from "../src/service.js";
import { initDataPaths } from "../src/storage.js";

const message = (messageId: string, text: string): IncomingMessage => ({
  messageId,
  text,
  chatId: "oc_group",
  chatType: "group",
  messageType: "text",
  addressed: true,
  senderType: "user",
  senderOpenId: "ou_user",
});

test("restores a scope session and /new rotates only that binding", async () => {
  const root = await mkdtemp(join(tmpdir(), "xiaoben-service-"));
  const seenFiles: Array<string | undefined> = [];
  const replies: string[] = [];
  const agent: AgentRuntime = {
    supportsImages: true,
    async run(request) {
      seenFiles.push(request.sessionFile);
      return { sessionId: `s${seenFiles.length}`, sessionFile: `/sessions/s${seenFiles.length}.jsonl`, text: "ok" };
    },
    async analyzeImage() { return "图片里有一个报错"; },
  };
  try {
    const service = new MessageService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply(_messageId, outbound) { replies.push(outbound.text); },
    });
    await service.handle(message("m1", "第一轮"));
    await service.handle(message("m2", "第二轮"));
    await service.handle(message("m3", "/new"));
    await service.handle(message("m4", "新会话"));
    assert.deepEqual(seenFiles, [undefined, "/sessions/s1.jsonl", undefined]);
    assert.match(replies[4]!, /共享业务记忆仍会保留/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("analyzes image bytes outside the persistent conversation", async () => {
  const root = await mkdtemp(join(tmpdir(), "xiaoben-image-"));
  const prompts: string[] = [];
  const agent: AgentRuntime = {
    supportsImages: true,
    async run(request) {
      prompts.push(request.prompt);
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "页面请求失败" };
    },
    async analyzeImage(image) {
      assert.equal(image.mimeType, "image/png");
      return "图片显示 500 错误";
    },
  };
  try {
    const service = new MessageService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply() {},
      async downloadImage() {
        return { type: "image", data: "base64", mimeType: "image/png" };
      },
    });
    await service.handle({
      ...message("image-1", ""),
      messageType: "image",
      imageKey: "img_1",
    });
    assert.match(prompts[0]!, /图片显示 500 错误/);
    assert.doesNotMatch(prompts[0]!, /base64/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps a skill command at the start for Pi native expansion", async () => {
  const root = await mkdtemp(join(tmpdir(), "xiaoben-skill-"));
  let prompt = "";
  const agent: AgentRuntime = {
    supportsImages: false,
    async run(request) {
      prompt = request.prompt;
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "ok" };
    },
    async analyzeImage() { throw new Error("not used"); },
  };
  try {
    const service = new MessageService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply() {},
    });
    await service.handle(message("skill-1", "/skill:issue-analysis 页面报错"));
    assert.match(prompt, /^\/skill:issue-analysis 页面报错 /);
    assert.match(prompt, /<shared_memory>/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("creates a group session and welcome card when the bot joins", async () => {
  const root = await mkdtemp(join(tmpdir(), "xiaoben-group-welcome-"));
  const sent: string[] = [];
  const agent: AgentRuntime = {
    supportsImages: false,
    async run() { throw new Error("not used"); },
    async analyzeImage() { throw new Error("not used"); },
  };
  try {
    const paths = await initDataPaths(root);
    const service = new MessageService(paths, agent, {
      async getChatMode() { return "group"; },
      async reply() {},
      async send(_chatId, outbound) {
        sent.push(outbound.text);
        return { messageId: "om_welcome" };
      },
    });
    await service.handleBotAdded({ eventId: "evt_group", chatId: "oc_group" });
    await service.handleBotAdded({ eventId: "evt_group", chatId: "oc_group" });
    assert.match(sent[0] ?? "", /大家好，我是小本/);
    assert.equal(sent.length, 1);
    assert.equal((await new ConversationStore(paths).readBinding("group:oc_group"))?.sessionId, "pending");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("creates one session for the welcome topic in a topic chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "xiaoben-topic-welcome-"));
  const agent: AgentRuntime = {
    supportsImages: false,
    async run() { throw new Error("not used"); },
    async analyzeImage() { throw new Error("not used"); },
  };
  try {
    const paths = await initDataPaths(root);
    const service = new MessageService(paths, agent, {
      async getChatMode() { return "topic"; },
      async reply() {},
      async send() { return { messageId: "om_welcome", threadId: "omt_welcome" }; },
    });
    await service.handleBotAdded({ eventId: "evt_topic", chatId: "oc_topic" });
    const binding = await new ConversationStore(paths).readBinding("topic:oc_topic:omt_welcome");
    assert.equal(binding?.sessionId, "pending");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
