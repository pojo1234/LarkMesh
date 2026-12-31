import { WecomGateway } from "../../packages/core/src/channels/wecom/client.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { normalizeWecomMessage } from "../../packages/core/src/channels/wecom/events.js";
import { chatKind, scopeKey } from "../../packages/core/src/channels/channel.js";
import { messageClaimKey, wecomEnterChatClaimKey } from "../../packages/core/src/conversation/claims.js";
import type { BaseMessage } from "@wecom/aibot-node-sdk";

describe("normalizeWecomMessage", () => {

  it("保留图文混排中所有图片的顺序", () => {
    const message = normalizeWecomMessage({
      msgid: "mixed-1", from: { userid: "u1" }, msgtype: "mixed",
      mixed: { msg_item: [
        { msgtype: "image", image: { url: "https://example.com/1.png" } },
        { msgtype: "text", text: { content: "比较两张图" } },
        { msgtype: "image", image: { url: "https://example.com/2.png" } },
      ] },
    } as unknown as BaseMessage);
    assert.deepEqual(message.imageKeys?.map((key) => JSON.parse(key).url), [
      "https://example.com/1.png", "https://example.com/2.png",
    ]);
  });

  it("保留企微提供的语音转写", () => {
    const message = normalizeWecomMessage({
      msgid: "voice-1", from: { userid: "u1" }, msgtype: "voice",
      voice: { content: " 帮我检查报告 " },
    } as unknown as BaseMessage);
    assert.equal(message.transcript, "帮我检查报告");
  });

  it("标准化单聊文本消息", () => {
    const body = {
      msgid: "msg001", aibotid: "aibot_001",
      chattype: "single", msgtype: "text",
      from: { userid: "user456" },
      text: { content: "你好机器人" },
      create_time: 1700000000,
    } as unknown as BaseMessage;

    const msg = normalizeWecomMessage(body);
    assert.equal(msg.messageId, "msg001");
    assert.equal(msg.chatId, "user456");
    assert.equal(msg.chatType, "single");
    assert.equal(msg.senderOpenId, "user456");
    assert.equal(msg.senderType, "user");
    assert.equal(msg.addressed, true);
    assert.equal(msg.text, "你好机器人");
    assert.equal(msg.messageType, "text");
  });

  it("标准化群聊文本消息", () => {
    const body = {
      msgid: "msg002", aibotid: "aibot_001",
      chattype: "group", chatid: "group789", msgtype: "text",
      from: { userid: "user456" },
      text: { content: "@Bot 你好" },
    } as unknown as BaseMessage;

    const msg = normalizeWecomMessage(body);
    assert.equal(msg.chatType, "group");
    assert.equal(msg.chatId, "group789");
    assert.equal(msg.text, "你好");
    assert.equal(msg.addressed, true);
  });

  it("提取混合消息中的文本", () => {
    const body = {
      msgid: "msg003", aibotid: "aibot_001",
      chattype: "single", msgtype: "mixed",
      from: { userid: "user456" },
      mixed: {
        msg_item: [
          { msgtype: "text", text: { content: "这段文字" } },
          { msgtype: "image", image: { url: "https://example.com/img.png", aeskey: "test-aes-key" } },
          { msgtype: "text", text: { content: "和这段文字" } },
        ],
      },
    } as unknown as BaseMessage;

    const msg = normalizeWecomMessage(body);
    assert.match(msg.text, /这段文字/);
    assert.match(msg.text, /和这段文字/);
    assert.equal(msg.messageType, "post");
    assert.match(msg.imageKeys?.[0] ?? "", /test-aes-key/);
  });

  it("纯图片消息保留下载资源", () => {
    const body = {
      msgid: "msg004", aibotid: "aibot_001",
      chattype: "single", msgtype: "image",
      from: { userid: "user456" },
      image: { url: "https://example.com/img.png" },
    } as unknown as BaseMessage;

    const msg = normalizeWecomMessage(body);
    assert.equal(msg.messageType, "image");
    assert.equal(JSON.parse(msg.imageKeys![0]!).url, "https://example.com/img.png");
    assert.match(msg.imageKeys?.[0] ?? "", /aesKey|url/);
  });

  it("语音/文件/视频消息返回占位文本", () => {
    for (const type of ["voice", "file", "video"]) {
      const body = {
        msgid: `msg_${type}`, aibotid: "aibot_001",
        chattype: "single", msgtype: type,
        from: { userid: "user456" },
      } as unknown as BaseMessage;

      const msg = normalizeWecomMessage(body);
      assert.ok(msg.text.length > 0, `${type} 应有占位文本`);
    }
  });
});

describe("企微引用解析", () => {
  /** 通过真实入站路径验证引用，避免依赖内部解析函数。 */
  const incoming = (quote?: BaseMessage["quote"]) => normalizeWecomMessage({
    msgid: "m", aibotid: "bot", chattype: "single", from: { userid: "u" }, msgtype: "text", quote,
  });

  it("提取文本引用", () => {
    assert.equal(incoming({ msgtype: "text", text: { content: "被引用的消息" } }).quote?.text, "被引用的消息");
  });

  it("混排引用按顺序提取正文和图片，避免重复图片占位", () => {
    const { quote } = incoming({ msgtype: "mixed", mixed: { msg_item: [
      { msgtype: "text", text: { content: "开头" } },
      { msgtype: "image", image: { url: "https://example.com/p.png" } },
      { msgtype: "text", text: { content: "结尾" } },
    ] } });
    assert.equal(quote?.text, "开头\n结尾");
    assert.deepEqual(quote?.imageKeys, [JSON.stringify({ url: "https://example.com/p.png" })]);
  });

  it("无引用返回 undefined", () => {
    assert.equal(incoming().quote, undefined);
  });
});

describe("scope 生成", () => {
  it("单聊 scope 含 botId", () => {
    const scope = scopeKey("wecom", "bot123", chatKind("single"), "user456");
    assert.equal(scope, "wecom:bot123:dm:user456");
  });

  it("群聊 scope 含 botId", () => {
    const scope = scopeKey("wecom", "bot123", chatKind("group"), "group789");
    assert.equal(scope, "wecom:bot123:group:group789");
  });
});

describe("去重键", () => {
  it("消息去重键含 botId 和 msgid", () => {
    const key = messageClaimKey("wecom", "bot123", "msg001");
    assert.equal(key, "wecom:bot123:msg001");
  });

  it("进会话去重键含 botId 和 userid", () => {
    const key = wecomEnterChatClaimKey("bot123", "chat789", "user456");
    assert.equal(key, "wecom:bot123:enter:chat789:user456");
  });
});

describe("botId 隔离", () => {
  it("不同 botId 的 scope 不同", () => {
    const scope1 = scopeKey("wecom", "bot1", chatKind("single"), "user1");
    const scope2 = scopeKey("wecom", "bot2", chatKind("single"), "user1");
    assert.notEqual(scope1, scope2);
  });

  it("单聊 Scope识别 p2p 和 single", () => {
    assert.equal(chatKind("p2p"), chatKind("single"));
  });

  it("不同 botId 的去重键不同", () => {
    const key1 = messageClaimKey("wecom", "bot1", "msg1");
    const key2 = messageClaimKey("wecom", "bot2", "msg1");
    assert.notEqual(key1, key2);
  });
});

it("企微定时投递检查渠道、机器人和完整的单聊或群聊 ID", async () => {
  const gateway = new WecomGateway({ enabled: true, botId: "bot", secret: "test" });
  const sent: string[] = [];
  Object.assign(gateway, { ws: {
    /** 记录通过校验的投递，禁止实际发送。 */
    async sendMessage(id: string) { sent.push(id); },
  } });
  const message = { kind: "answer" as const, text: "提醒" };
  const target = { channel: "wecom" as const, chatId: "u:1", scope: "wecom:bot:dm:u:1" };
  await gateway.sendScheduled(target, message);
  await gateway.sendScheduled({ ...target, scope: "wecom:bot:group:g", chatId: "g" }, message);
  await assert.rejects(gateway.sendScheduled({ ...target, channel: "dingtalk" }, message), /不匹配/);
  await assert.rejects(gateway.sendScheduled({ ...target, scope: "wecom:other:dm:u:1" }, message), /不匹配/);
  await assert.rejects(gateway.sendScheduled({ ...target, chatId: "u" }, message), /不匹配/);
  assert.deepEqual(sent, ["u:1", "g"]);
});

it("企微只订阅一次消息，成功或失败后都释放回复帧，进入会话不保留帧", async () => {
  const gateway = new WecomGateway({ enabled: true, botId: "test", secret: "test" });
  const callbacks = new Map<string, (frame: unknown) => Promise<void>>();
  const frames: boolean[] = [];
  const received: string[] = [];
  Object.assign(gateway, { ws: {
    /** 捕获 SDK 事件以便同步等待回调完成。 */
    on(event: string, callback: (frame: unknown) => Promise<void>) { callbacks.set(event, callback); },
    connect: () => {},
    disconnect: () => {},
    /** 记录流是否结束，不建立真实连接。 */
    async replyStream(_headers: unknown, _id: string, _text: string, finish: boolean) { frames.push(finish); },
  } });
  gateway.start({
    onSelection: () => "unavailable",
    onWelcome: async ({ chatId }) => { received.push(chatId); },
    /** 在回复结束前再次收到相同消息时，旧帧仍须有效。 */
    async onMessage({ messageId }) {
      received.push(messageId);
      if (messageId === "failed") throw new Error("模拟处理失败");
      await gateway.updateProgress(messageId, "处理中");
      await gateway.reply(messageId, { kind: "answer", text: "完成" });
    },
  });
  try {
    assert.deepEqual([...callbacks.keys()].filter((event) => event.startsWith("message")), ["message"]);
    const receive = callbacks.get("message")!;
    const body = { msgid: "ok", from: { userid: "u" }, chatid: "chat", msgtype: "text", text: { content: "测试" } };
    const frame = { body, headers: { req_id: "test" } };
    await Promise.all([receive(frame), receive(frame)]);
    await receive({ ...frame, body: { ...body, msgid: "failed" } });
    await callbacks.get("event.enter_chat")!({ ...frame, body: { ...body, msgid: "enter" } });
    assert.deepEqual(received, ["ok", "failed", "chat"]);
    assert.deepEqual(frames, [false, true]);
    for (const id of ["ok", "failed", "enter"]) {
      await assert.rejects(gateway.reply(id, { kind: "answer", text: "过期" }), /上下文已失效/);
    }
  } finally {
    gateway.stop();
  }
});

it("企微仅在有效选择后更新为带有效跳转的无按钮通知", async () => {
  const gateway = new WecomGateway({ enabled: true, botId: "test", secret: "test" });
  let click!: (frame: unknown) => void;
  const updates: unknown[] = [];
  Object.assign(gateway, { ws: {
    on(event: string, cb: typeof click) { if (event === "event.template_card_event") click = cb; },
    connect() {}, disconnect() {},
    async updateTemplateCard(_frame: unknown, card: unknown) { updates.push(card); },
  } });
  gateway.start({
    onSelection: (user, token) => user === "owner" && token === "test:1" ? "selected" : "forbidden",
    onMessage: async () => {}, onWelcome: async () => {},
  });
  const trigger = (userid: string, task_id: string, event_key = "dfsel:test:1") => click({ headers: {}, body: {
    from: { userid }, event: { template_card_event: { event_key, task_id } },
  } });
  trigger("other", "test");
  trigger("owner", "wrong");
  trigger("owner", "test");
  assert.deepEqual(updates, [{ card_type: "text_notice", task_id: "test",
    main_title: { title: "已收到选择" }, card_action: { type: 1, url: "https://work.weixin.qq.com/" } }]);
  trigger("owner", "test", "lmsel:test:1");
  assert.equal(updates.length, 2);
  gateway.stop();
});
