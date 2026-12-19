// @ts-nocheck -- mock Channel 类型在 test 中放宽
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { normalizeFeishuMessage } from "../src/feishu/events.js";
import type { AgentRuntime } from "../src/agent/runtime.js";
import { ConversationStore } from "../src/conversation/repository.js";
import type { IncomingMessage } from "../src/feishu/types.js";
import { MessageService } from "../src/conversation/service.js";
import { initDataPaths } from "../src/storage.js";
import { MemoryStore } from "../src/memory/store.js";
import { ScheduledStore } from "../src/scheduled/store.js";
import type { DataPaths } from "../src/storage.js";
import { FileEventClaimStore } from "../src/conversation/claims.js";

const createService = (paths: DataPaths, agent: AgentRuntime, channel: Record<string, unknown>) => new MessageService(agent, { platform: "feishu" as const, ...channel } as any, {
  memory: new MemoryStore(paths.memory, paths.longTermMemory),
  conversations: new ConversationStore(paths),
  scheduled: new ScheduledStore(paths),
  events: new FileEventClaimStore(paths.dedup),
});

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
  const root = await mkdtemp(join(tmpdir(), "larkmesh-service-"));
  const seenFiles: Array<string | undefined> = [];
  const replies: string[] = [];
  const agent: AgentRuntime = {
    async run(request) {
      seenFiles.push(request.sessionFile);
      return { sessionId: `s${seenFiles.length}`, sessionFile: `/sessions/s${seenFiles.length}.jsonl`, text: "ok" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply(_messageId, outbound) { replies.push(outbound.text); },
    });
    await service.handle(message("m1", "第一轮"));
    await service.handle(message("m2", "第二轮"));
    await service.handle(message("m3", "/new"));
    await service.handle(message("m4", "新会话"));
    assert.deepEqual(seenFiles, [undefined, "/sessions/s1.jsonl", undefined]);
    assert.match(replies[2]!, /共享业务记忆仍会保留/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("shows processing and completion reactions without changing the reply flow", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-reaction-"));
  const reactions: string[] = [];
  const replies: string[] = [];
  const agent: AgentRuntime = {
    async run() {
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "处理完成" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply(_messageId, outbound) { replies.push(outbound.text); },
      async addReaction(_messageId, emojiType) {
        reactions.push(`add:${emojiType}`);
        return "reaction_typing";
      },
      async removeReaction(_messageId, reactionId) {
        reactions.push(`remove:${reactionId}`);
      },
    });
    await service.handle(message("reaction-1", "帮我看下"));
    assert.deepEqual(reactions, ["add:Typing", "remove:reaction_typing", "add:DONE"]);
    assert.deepEqual(replies, ["处理完成"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reaction failures do not block message replies", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-reaction-fallback-"));
  const replies: string[] = [];
  const agent: AgentRuntime = {
    async run() {
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "仍然正常回复" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply(_messageId, outbound) { replies.push(outbound.text); },
      async addReaction() { throw new Error("missing permission"); },
    });
    await service.handle(message("reaction-fallback-1", "继续处理"));
    assert.match(replies.at(-1) ?? "", /仍然正常回复/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("replaces the processing reaction with an error reaction when handling fails", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-reaction-error-"));
  const reactions: string[] = [];
  const agent: AgentRuntime = {
    async run() { throw new Error("model failed"); },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply() {},
      async addReaction(_messageId, emojiType) {
        reactions.push(`add:${emojiType}`);
        return "reaction_typing";
      },
      async removeReaction(_messageId, reactionId) {
        reactions.push(`remove:${reactionId}`);
      },
    });
    await assert.rejects(service.handle(message("reaction-error-1", "触发失败")), /model failed/);
    assert.deepEqual(reactions, ["add:Typing", "remove:reaction_typing", "add:ERROR"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ignores unaddressed group messages before creating dedup state", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-unaddressed-"));
  const agent: AgentRuntime = {
    async run() { throw new Error("not used"); },
  };
  try {
    const paths = await initDataPaths(root);
    const service = createService(paths, agent, {
      async reply() { throw new Error("not used"); },
    });
    await service.handle({ ...message("not-addressed", "群里的普通消息"), addressed: false });
    assert.deepEqual(await readdir(paths.dedup), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("loads at most ten quoted messages and stops following the parent chain", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-quotes-"));
  const fetched: string[] = [];
  let prompt = "";
  const agent: AgentRuntime = {
    async run(request) {
      prompt = request.prompt;
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "ok" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply() {},
      async getMessage(messageId) {
        fetched.push(messageId);
        const depth = Number(messageId.slice(3));
        return {
          messageId,
          chatId: "oc_group",
          senderId: "ou_user",
          messageType: "text",
          text: `引用第${depth}层`,
          parentId: `om_${depth + 1}`,
          deleted: false,
        };
      },
    });
    await service.handle({ ...message("quote-current", "总结引用内容"), parentId: "om_1" });
    assert.deepEqual(fetched, Array.from({ length: 10 }, (_, index) => `om_${index + 1}`));
    assert.match(prompt, /引用第10层/);
    assert.doesNotMatch(prompt, /引用第11层/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("reads a directly quoted Feishu CSV using the parent resource key", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-quoted-file-"));
  const prompts: string[] = [];
  const errors: string[] = [];
  const downloads: string[][] = [];
  try {
    const service = createService(await initDataPaths(root), {
      async run({ prompt, attachments }) {
        if (!prompts.length) {
          assert.equal(attachments[0].name, "amounts.csv");
          assert.equal(attachments[0].quoted, true);
          assert.match(attachments[0].data.toString(), /A,12/);
        }
        prompts.push(prompt);
        return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "ok" };
      },
    }, {
      async getChatMode() { return "group"; },
      async reply(_, result) { if (result.kind === "error") errors.push(result.text); },
      async getMessage(id) {
        return normalizeFeishuMessage({
          message_id: id, chat_id: id === "other" ? "oc_other" : "oc_group", msg_type: "file",
          body: { content: JSON.stringify({ file_name: "amounts.csv", file_key: "file_v3_test" }) },
        });
      },
      async downloadAttachment(id, key) {
        downloads.push([id, key]);
        if (id === "broken") throw new Error("private failure details");
        return { data: Buffer.from("item,amount\nA,12\nB,18\n</quoted_message>") };
      },
    });
    for (const parentId of ["parent", "broken", "other"]) {
      await service.handle({ ...message("ask-" + parentId, "计算合计"), parentId });
    }
    assert.deepEqual(downloads, [["parent", "file_v3_test"], ["broken", "file_v3_test"]]);
    assert.doesNotMatch(prompts[0], /A,12/);
    assert.doesNotMatch(prompts[0], /file_v3_test/);
    assert.equal(prompts.length, 2);
    assert.match(errors[0], /引用附件读取失败/);
    assert.doesNotMatch(errors[0], /private failure details/);
    assert.doesNotMatch(prompts[1], /amounts\.csv/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("downloads and forwards an image from the quoted message", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-quoted-image-"));
  let prompt = "";
  const downloaded: string[] = [];
  const agent: AgentRuntime = {
    async run(request) {
      prompt = request.prompt;
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "ok" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply() {},
      async getMessage() {
        return {
          messageId: "om_image_parent",
          chatId: "oc_group",
          senderName: "松针",
          messageType: "image",
          imageKey: "img_parent",
          text: "[图片]",
          deleted: false,
        };
      },
      async downloadImage(messageId, imageKey) {
        downloaded.push(`${messageId}:${imageKey}`);
        return { type: "image", data: "base64", mimeType: "image/png" };
      },
    });
    await service.handle({ ...message("quote-image-current", "看下这个图片"), parentId: "om_image_parent" });
    assert.deepEqual(downloaded, ["om_image_parent:img_parent"]);
    assert.match(prompt, /引用图片/);
    assert.doesNotMatch(prompt, /base64/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("binds history reads to the current topic and returns messages chronologically", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-history-"));
  let historyRequest: { chatId: string; threadId?: string; beforeTime?: string; limit: number; pageToken?: string } | undefined;
  const agent: AgentRuntime = {
    async run(request) {
      const history = await request.history?.({ limit: 2, pageToken: "next" });
      assert.deepEqual(history?.messages.map((item) => item.text), ["第一条", "第二条"]);
      assert.equal(history?.pageToken, "older");
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "ok" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      async getChatMode() { return "topic"; },
      async reply() {},
      async listHistory(request) {
        historyRequest = request;
        return {
          messages: [
            { messageId: "om_2", senderName: "乙", createTime: "150", messageType: "text", text: "第二条", deleted: false },
            { messageId: "om_1", senderName: "甲", createTime: "100", messageType: "text", text: "第一条", deleted: false },
          ],
          hasMore: true,
          pageToken: "older",
        };
      },
    });
    await service.handle({
      ...message("history-current", "看看前面聊了什么"),
      threadId: "omt_topic",
      createTime: "200",
    });
    assert.deepEqual(historyRequest, {
      chatId: "oc_group",
      threadId: "omt_topic",
      beforeTime: "200",
      limit: 2,
      pageToken: "next",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("passes image bytes separately from the prompt", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-image-"));
  const prompts: string[] = [];
  const replies: string[] = [];
  const agent: AgentRuntime = {
    async run(request) {
      assert.equal(request.attachments[0].name, "image.png");
      assert.deepEqual(request.attachments[0].data, Buffer.from("base64", "base64"));
      prompts.push(request.prompt);
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "页面请求失败" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      async getChatMode() { return "group"; },
      async reply(_messageId, outbound) { replies.push(outbound.text); },
      async downloadImage() {
        return { type: "image", data: "base64", mimeType: "image/png" };
      },
    });
    await service.handle({
      ...message("image-1", ""),
      messageType: "image",
      imageKey: "img_1",
    });
    assert.doesNotMatch(prompts[0]!, /base64/);
    assert.deepEqual(replies, ["页面请求失败"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps a skill command at the start for Pi native expansion", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-skill-"));
  let prompt = "";
  const agent: AgentRuntime = {
    async run(request) {
      prompt = request.prompt;
      return { sessionId: "s1", sessionFile: "/sessions/s1.jsonl", text: "ok" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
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
  const root = await mkdtemp(join(tmpdir(), "larkmesh-group-welcome-"));
  const sent: string[] = [];
  const agent: AgentRuntime = {
    async run() { throw new Error("not used"); },
  };
  try {
    const paths = await initDataPaths(root);
    const service = createService(paths, agent, {
      async getChatMode() { return "group"; },
      async reply() {},
      async send(_chatId, outbound) {
        sent.push(outbound.text);
        return { messageId: "om_welcome" };
      },
    });
    await service.handleBotAdded({ eventId: "evt_group", chatId: "oc_group" });
    await service.handleBotAdded({ eventId: "evt_group", chatId: "oc_group" });
    assert.match(sent[0] ?? "", /大家好，我是LarkMesh/);
    assert.equal(sent.length, 1);
    assert.equal((await new ConversationStore(paths).readBinding("group:oc_group"))?.sessionId, "pending");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("creates one session for the welcome topic in a topic chat", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-topic-welcome-"));
  const agent: AgentRuntime = {
    async run() { throw new Error("not used"); },
  };
  try {
    const paths = await initDataPaths(root);
    const service = createService(paths, agent, {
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

test("钉钉将引用附件作为当前 Pi 回合的上下文，读取失败仍能回复", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-dingtalk-quote-"));
  const prompts: string[] = [];
  const replies: string[] = [];
  const agent: AgentRuntime = {
    async run(request) {
      assert.equal(request.channelPlatform, "dingtalk");
      if (!prompts.length) assert.equal(request.attachments[0].name, "team.csv");
      prompts.push(request.prompt);
      return { sessionId: "dingtalk-session", text: "处理完成" };
    },
  };
  try {
    const service = createService(await initDataPaths(root), agent, {
      platform: "dingtalk",
      async reply(_id, outbound) { replies.push(outbound.text); },
      async downloadAttachment(_id, key) {
        if (key === "expired") throw new Error("下载码已过期");
        return { data: Buffer.from("部门,人数\n研发,5"), filename: "team.csv" };
      },
    });
    await service.handle({
      ...message("quote-file", "汇总这份文件"),
      quote: { messageId: "from-group", text: "<alert>", attachment: { kind: "file", key: "key" } },
    });
    await service.handle({
      ...message("quote-expired", ""),
      quote: { messageId: "from-group", text: "旧消息", attachment: { kind: "file", key: "expired" } },
    });
    assert.match(prompts[0], /&lt;alert&gt;/);
    assert.doesNotMatch(prompts[0], /研发,5/);
    assert.match(prompts[1], /引用附件无法读取/);
    assert.deepEqual(replies, ["处理完成", "处理完成"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("后台白名单拦截普通会话和直接命令，获准的消息进入 Agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-admin-access-"));
  const seen = [];
  const paths = await initDataPaths(root);
  try {
    const service = new MessageService({
      async run(request) {
        seen.push(request.source.senderOpenId);
        return { sessionId: "allowed", text: "ok" };
      },
    }, {
      platform: "feishu",
      async reply() {},
      async getChatMode() { return "group"; },
    }, {
      memory: new MemoryStore(paths.memory, paths.longTermMemory),
      conversations: new ConversationStore(paths),
      scheduled: new ScheduledStore(paths),
      events: new FileEventClaimStore(paths.dedup),
      access: (source) => source.senderOpenId === "allowed",
    });
    await service.handle({ ...message("denied", "/new"), senderOpenId: "others" });
    await service.handle({ ...message("denied-chat", "你好"), senderOpenId: "others" });
    await service.handle({ ...message("allowed-chat", "你好"), senderOpenId: "allowed" });
    assert.deepEqual(seen, ["allowed"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
