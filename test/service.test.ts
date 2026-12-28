import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { conversationStore, eventStore, scheduledStore } from "./support/stores.js";
import { normalizeFeishuMessage } from "../packages/core/src/channels/feishu/events.js";
import { DisabledAgent, type AgentRuntime, type AgentTurnRequest } from "../packages/core/src/agent/runtime.js";
import type { Channel, IncomingMessage } from "../packages/core/src/channels/channel.js";
import { MessageService } from "../packages/core/src/conversation/service.js";
import { initDataPaths } from "../packages/core/src/storage.js";
import { MemoryStore } from "../packages/core/src/memory/store.js";
import type { DataPaths } from "../packages/core/src/storage.js";

/** 建立可由测试显式放行的异步等待点。 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** 装配隔离存储及可替换的渠道和模型。 */
const createService = (paths: DataPaths, agent: AgentRuntime, channel: Partial<Channel> & Pick<Channel, "reply">,
  conversations = conversationStore(), events = eventStore()) => new MessageService(agent, { platform: "feishu", ...channel }, {
  memory: new MemoryStore(paths.memory, paths.longTermMemory),
  conversations,
  scheduled: scheduledStore(),
  events,
});

/** 构造已提及机器人的群消息。 */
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
    const events = eventStore();
    const service = createService(paths, agent, {
      async reply() { throw new Error("not used"); },
    }, undefined, events);
    await service.handle({ ...message("not-addressed", "群里的普通消息"), addressed: false });
    assert.equal(events.claimed.size, 0);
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
    assert.match(prompt, /<quoted_message [^>]*relation="direct"[^>]*>\n引用第1层/);
    assert.match(prompt, /<quoted_message [^>]*relation="ancestor"[^>]*>\n引用第2层/);
    assert.doesNotMatch(prompt, /引用第11层/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("话题直接引用只带目标附件，不把话题根当作第二条引用，也不跨线程读取", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-thread-"));
  const turns: AgentTurnRequest[] = [];
  const downloads: string[] = [];
  const fetched: string[] = [];
  try {
    const service = createService(await initDataPaths(root), {
      async run(request) { turns.push(request); return { text: "ok" }; },
    }, {
      async getChatMode() { return "topic"; },
      async reply() {},
      async getMessage(id) {
        fetched.push(id);
        return normalizeFeishuMessage({
          chat_id: "oc_group", thread_id: id === "other" ? "t2" : "t1",
          message_id: id, parent_id: id === "root" ? undefined : "root", msg_type: "post",
          body: { content: JSON.stringify({
            content: [[{ tag: "text", text: id === "target" ? "甜瓜492" : "石榴813" }]],
            files: [{ file_key: "resource", file_name: "样本.csv" }],
          }) },
        });
      },
      async downloadAttachment(id, key) {
        downloads.push(id + "/" + key);
        return { data: Buffer.from("value\n1") };
      },
    });
    for (const parentId of ["target", "other", "root"]) {
      await service.handle({ ...message("ask-" + parentId, "这条消息的代号？"), parentId, rootId: "root", threadId: "t1" });
    }
    assert.deepEqual(fetched, ["target", "other", "root"]);
    assert.deepEqual(downloads, ["target/resource", "root/resource"]);
    assert.equal(turns[0]?.attachments?.[0]?.quoted, true);
    assert.match(turns[0]!.prompt, /甜瓜492/);
    assert.doesNotMatch(turns[0]!.prompt, /<chat_attachments count="0"/);
    assert.doesNotMatch(turns[0]!.prompt, /石榴813|resource/);
    assert.doesNotMatch(turns[1]!.prompt, /石榴813/);
    assert.match(turns[1]!.prompt, /<chat_attachments count="0"/);
    assert.match(turns[2]!.prompt, /石榴813/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("飞书 post 纯附件不会被空消息过滤，多文件保序，读取失败不交给模型猜测", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-post-"));
  const turns: AgentTurnRequest[] = [];
  const errors: string[] = [];
  try {
    const service = createService(await initDataPaths(root), {
      async run(request) { turns.push(request); return { text: "ok" }; },
    }, {
      async reply(_, result) { if (result.kind === "error") errors.push(result.text); },
      async downloadAttachment(id, key) {
        if (key === "bad") throw new Error("sensitive-api-detail");
        return { data: Buffer.from(id + key) };
      },
    });
    const files = [{ key: "a", name: "a.png" }, { key: "b", name: "b.csv" }];
    await service.handle({ ...message("post", ""), messageType: "post", files });
    await service.handle({ ...message("fail", "总结"), messageType: "post", files: [{ key: "bad" }] });
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0]?.attachments?.map(f => [f.name, f.data.toString(), f.quoted]),
      [["a.png", "posta", false], ["b.csv", "postb", false]]);
    assert.match(errors[0]!, /附件/);
    assert.doesNotMatch(errors[0]!, /sensitive-api-detail/);
  } finally { await rm(root, { recursive: true, force: true }); }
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
          assert.ok(attachments?.[0]);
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
    assert.doesNotMatch(prompts[0]!, /A,12/);
    assert.doesNotMatch(prompts[0]!, /file_v3_test/);
    assert.equal(prompts.length, 2);
    assert.match(errors[0]!, /引用附件读取失败/);
    assert.doesNotMatch(errors[0]!, /private failure details/);
    assert.doesNotMatch(prompts[1]!, /amounts\.csv/);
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
          imageKeys: ["img_parent"],
          text: "[图片]",
          deleted: false,
        };
      },
      async downloadImage(messageId, imageKey) {
        downloaded.push(`${messageId}:${imageKey}`);
        return { data: Buffer.from("base64", "base64"), mimeType: "image/png" };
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
      assert.ok(request.attachments?.[0]);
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
        return { data: Buffer.from("base64", "base64"), mimeType: "image/png" };
      },
    });
    await service.handle({
      ...message("image-1", ""),
      messageType: "image",
      imageKeys: ["img_1"],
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
    const conversations = conversationStore();
    const service = createService(paths, agent, {
      async getChatMode() { return "group"; },
      async reply() {},
      async send(_chatId, outbound) {
        sent.push(outbound.text);
        return { messageId: "om_welcome" };
      },
    }, conversations);
    await service.handleWelcome({ eventId: "evt_group", chatId: "oc_group" });
    await service.handleWelcome({ eventId: "evt_group", chatId: "oc_group" });
    assert.match(sent[0] ?? "", /大家好，我是LarkMesh/);
    assert.equal(sent.length, 1);
    assert.equal((conversations.bindings.get("group:oc_group"))?.sessionId, "pending");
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
    const conversations = conversationStore();
    const service = createService(paths, agent, {
      async getChatMode() { return "topic"; },
      async reply() {},
      async send() { return { messageId: "om_welcome", threadId: "omt_welcome" }; },
    }, conversations);
    await service.handleWelcome({ eventId: "evt_topic", chatId: "oc_topic" });
    const binding = conversations.bindings.get("topic:oc_topic:omt_welcome");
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
      assert.equal(request.source.platform, "dingtalk");
      if (!prompts.length) assert.equal(request.attachments?.[0]?.name, "team.csv");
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
    assert.match(prompts[0]!, /&lt;alert&gt;/);
    assert.doesNotMatch(prompts[0]!, /研发,5/);
    assert.match(prompts[1]!, /引用附件无法读取/);
    assert.deepEqual(replies, ["处理完成", "处理完成"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("后台白名单拦截普通会话和直接命令，获准的消息进入 Agent", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-admin-access-"));
  const seen: Array<string | undefined> = [];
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
      conversations: conversationStore(),
      scheduled: scheduledStore(),
      events: eventStore(),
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

test("同一会话从附件准备开始排队，后续消息接续新文件，重置不会被旧回合覆盖", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-session-order-"));
  const started = deferred();
  const finish = deferred();
  const files: Array<string | undefined> = [];
  try {
    const paths = await initDataPaths(root);
    const conversations = conversationStore();
    const service = createService(paths, {
      async run({ sessionFile }) {
        files.push(sessionFile);
        return { sessionFile: `s${files.length}.jsonl`, sessionId: String(files.length), text: "完成" };
      },
    }, {
      platform: "dingtalk",
      async downloadAttachment() {
        started.resolve();
        await finish.promise;
        return { data: Buffer.from("test") };
      },
      async reply() {},
    }, conversations);
    const enqueue = t.mock.method(conversations.sessions, "run");
    const first = service.handle({ ...message("a", "读取"), messageType: "file", attachmentKey: "file" });
    await started.promise;
    const second = service.handle(message("b", "继续"));
    const scope = "dingtalk::group:oc_group";
    await waitFor(() => enqueue.mock.callCount() === 2);
    const reset = service.handle(message("c", "/new"));
    await waitFor(() => enqueue.mock.callCount() === 3);
    const next = service.handle(message("d", "新问题"));
    finish.resolve();
    await Promise.all([first, second, reset, next]);
    assert.deepEqual(files, [undefined, "s1.jsonl", undefined]);
    const binding = conversations.bindings.get(scope);
    assert.equal(binding?.generation, 1);
    assert.equal(binding?.sessionFile, "s3.jsonl");
    assert.equal(enqueue.mock.callCount(), 4);
  } finally {
    finish.resolve();
    await rm(root, { recursive: true, force: true });
  }
});

/** 等待事件真正进入队列，不使用固定延迟判断处理先后。 */
async function waitFor(condition: () => boolean) {
  const until = Date.now() + 2000;
  while (!condition()) {
    assert.ok(Date.now() < until, "等待消息入队超时");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("企微进度帧完成后只发送一次最终帧，重复事件不启动新流", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-stream-"));
  try {
    const frames: string[] = [];
    const service = createService(await initDataPaths(root), {
      async run(request) {
        assert.ok(request.onProgress);
        request.onProgress("处理中");
        return { sessionId: "s1", text: "已完成" };
      },
    }, {
      platform: "wecom",
      async updateProgress(id, text) {
        await new Promise((resolve) => setImmediate(resolve));
        frames.push(`${id}:${text}`);
      },
      async reply(id, result) { frames.push(`${id}:${result.text}`); },
    });
    const incoming = { ...message("stream-id", "查看进度"), chatType: "single" };
    await service.handle(incoming);
    await service.handle(incoming);
    assert.deepEqual(frames, ["stream-id:正在处理...", "stream-id:处理中", "stream-id:已完成"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("关闭模型时的配置提示保留现有会话绑定", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-disabled-"));
  try {
    const conversations = conversationStore();
    const previous = { ...await conversations.ensureBinding("group:oc_group"), sessionId: "s1", sessionFile: "s1.jsonl" };
    await conversations.writeBinding(previous);
    const service = createService(await initDataPaths(root), new DisabledAgent(), {
      async reply(_id, answer) { assert.match(answer.text, /模型尚未配置/); },
    }, conversations);
    await service.handle(message("disabled", "继续"));
    assert.deepEqual(conversations.bindings.get(previous.scope), previous);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("追问查询记忆时首轮结束，追问仍在后来的 /new 之前接续旧会话", async () => {
  const conversations = conversationStore();
  const memory = new MemoryStore("unused", "unused");
  const started = deferred();
  const preparing = deferred();
  const finish = deferred();
  const ready = deferred();
  const files: Array<string | undefined> = [];
  /** 只延迟追问的记忆查询，复现首轮先结束的情况。 */
  memory.search = async (query) => {
    if (query === "追问") {
      preparing.resolve();
      await ready.promise;
    }
    return [];
  };
  const service = new MessageService({
    /** 首轮已结束时无法再合并追问。 */
    trySteer() { return undefined; },
    /** 记录实际使用的会话文件并控制首轮完成时间。 */
    async run({ source, sessionFile }) {
      files.push(sessionFile);
      if (source.messageId === "first") {
        started.resolve();
        await finish.promise;
      }
      return { text: "完成", sessionId: source.messageId, sessionFile: `${source.messageId}.jsonl` };
    },
  }, { platform: "feishu", async reply() {} }, { conversations, memory, scheduled: scheduledStore(), events: eventStore() });
  const first = service.handle(message("first", "首轮"));
  await started.promise;
  const follow = service.handle(message("follow", "追问"));
  await preparing.promise;
  const reset = service.handle(message("reset", "/new"));
  finish.resolve();
  await first;
  ready.resolve();
  await Promise.all([follow, reset]);
  assert.deepEqual(files, [undefined, "first.jsonl"]);
  const binding = conversations.bindings.get("group:oc_group");
  assert.equal(binding?.generation, 1);
  assert.equal(binding?.sessionFile, undefined);
});

test("追问成功合并时不重复执行，排队的重置仍等待首轮结束", async () => {
  const queue = conversationStore().sessions;
  const finish = deferred();
  const joined = deferred();
  const first = queue.run("scope", () => finish.promise);
  const follow = queue.run("scope", async () => assert.fail("不应另开回合"), async () => {
    joined.resolve();
    return "merged";
  });
  let reset = false;
  const after = queue.run("scope", async () => { reset = true; });
  await joined.promise;
  assert.equal(reset, false);
  finish.resolve();
  assert.equal(await follow, "merged");
  await Promise.all([first, after]);
  assert.equal(reset, true);
});

test("企微欢迎消息按机器人和用户隔离，与首条私聊共用会话", async () => {
  const root = await mkdtemp(join(tmpdir(), "larkmesh-welcome-"));
  try {
    const paths = await initDataPaths(root);
    const conversations = conversationStore();
    const events = eventStore();
    const welcomes: string[] = [];
    for (const botId of ["one", "two"]) {
      const service = createService(paths, new DisabledAgent(), {
        platform: "wecom", botId,
        /** 记录每个机器人的实际欢迎次数。 */
        async send(chatId) { welcomes.push(chatId); return { messageId: botId }; },
        async reply() {},
      }, conversations, events);
      const enter = { chatId: "chat", senderOpenId: "user" };
      await Promise.all([service.handleWelcome(enter), service.handleWelcome(enter),
        service.handle({ ...message("same", "你好"), chatId: "user", chatType: "single", senderOpenId: "user" })]);
    }
    assert.deepEqual(welcomes, ["chat", "chat"]);
    assert.deepEqual([...conversations.bindings.keys()], ["wecom:one:dm:user", "wecom:two:dm:user"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
