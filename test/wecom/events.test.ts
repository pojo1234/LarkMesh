import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeWecomMessage,
  extractQuote,
  wecomConversationScope,
  wecomClaimKey,
  wecomEnterChatClaimKey,
} from "../../src/wecom/events.js";
import type { BaseMessage } from "@wecom/aibot-node-sdk";

describe("normalizeWecomMessage", () => {
  const botId = "bot123";

  it("标准化单聊文本消息", () => {
    const body = {
      msgid: "msg001", aibotid: "aibot_001",
      chattype: "single", msgtype: "text",
      from: { userid: "user456" },
      text: { content: "你好机器人" },
      create_time: 1700000000,
    } as unknown as BaseMessage;

    const msg = normalizeWecomMessage(body, botId);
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

    const msg = normalizeWecomMessage(body, botId);
    assert.equal(msg.chatType, "group");
    assert.equal(msg.chatId, "group789");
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
          { msgtype: "image", image: { url: "https://example.com/img.png" } },
          { msgtype: "text", text: { content: "和这段文字" } },
        ],
      },
    } as unknown as BaseMessage;

    const msg = normalizeWecomMessage(body, botId);
    assert.match(msg.text, /这段文字/);
    assert.match(msg.text, /和这段文字/);
  });

  it("纯图片消息返回占位文本", () => {
    const body = {
      msgid: "msg004", aibotid: "aibot_001",
      chattype: "single", msgtype: "image",
      from: { userid: "user456" },
      image: { url: "https://example.com/img.png" },
    } as unknown as BaseMessage;

    const msg = normalizeWecomMessage(body, botId);
    assert.match(msg.text, /图片/);
  });

  it("语音/文件/视频消息返回占位文本", () => {
    for (const type of ["voice", "file", "video"]) {
      const body = {
        msgid: `msg_${type}`, aibotid: "aibot_001",
        chattype: "single", msgtype: type,
        from: { userid: "user456" },
      } as unknown as BaseMessage;

      const msg = normalizeWecomMessage(body, botId);
      assert.ok(msg.text.length > 0, `${type} 应有占位文本`);
    }
  });
});

describe("extractQuote", () => {
  it("提取文本引用", () => {
    const quote = extractQuote({ msgtype: "text", text: { content: "被引用的消息" } } as any);
    assert.equal(quote, "被引用的消息");
  });

  it("提取混合消息引用中的文本", () => {
    const quote = extractQuote({
      msgtype: "mixed", mixed: { msg_item: [{ msgtype: "text", text: { content: "混合引用文本" } }] },
    } as any);
    assert.equal(quote, "混合引用文本");
  });

  it("无引用返回 undefined", () => {
    assert.equal(extractQuote(undefined), undefined);
  });
});

describe("scope 生成", () => {
  it("单聊 scope 含 botId", () => {
    const scope = wecomConversationScope("bot123", "single", "user456");
    assert.equal(scope, "wecom:bot123:dm:user456");
  });

  it("群聊 scope 含 botId", () => {
    const scope = wecomConversationScope("bot123", "group", "group789");
    assert.equal(scope, "wecom:bot123:group:group789");
  });
});

describe("去重键", () => {
  it("消息去重键含 botId 和 msgid", () => {
    const key = wecomClaimKey("bot123", "msg001");
    assert.equal(key, "wecom:bot123:msg001");
  });

  it("进会话去重键含 botId 和 userid", () => {
    const key = wecomEnterChatClaimKey("bot123", "chat789", "user456");
    assert.equal(key, "wecom:bot123:enter:chat789:user456");
  });
});

describe("botId 隔离", () => {
  it("不同 botId 的 scope 不同", () => {
    const scope1 = wecomConversationScope("bot1", "single", "user1");
    const scope2 = wecomConversationScope("bot2", "single", "user1");
    assert.notEqual(scope1, scope2);
  });

  it("单聊 Scope识别 p2p 和 single", () => {
    assert.equal(wecomConversationScope("bot1", "single", "user1"), "wecom:bot1:dm:user1");
  });

  it("不同 botId 的去重键不同", () => {
    const key1 = wecomClaimKey("bot1", "msg1");
    const key2 = wecomClaimKey("bot2", "msg1");
    assert.notEqual(key1, key2);
  });
});