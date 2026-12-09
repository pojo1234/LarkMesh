import assert from "node:assert/strict";
import test from "node:test";
import {
  conversationScope,
  normalizeBotAddedEvent,
  normalizeFeishuEvent,
  normalizeFeishuMessage,
} from "../src/feishu/events.js";
import { detectImageMimeType } from "../src/feishu/client.js";

const event = (overrides: Record<string, unknown> = {}) => ({
  sender: { sender_id: { open_id: "ou_user" } },
  message: {
    message_id: "om_1",
    chat_id: "oc_chat",
    chat_type: "group",
    message_type: "text",
    content: JSON.stringify({ text: "你好" }),
    ...overrides,
  },
});

test("normalizes Feishu event and separates topic scopes", () => {
  const normal = normalizeFeishuEvent(event());
  const topic = normalizeFeishuEvent(event({ thread_id: "omt_topic" }));
  assert.equal(normal.text, "你好");
  assert.equal(conversationScope(normal), "group:oc_chat");
  assert.equal(conversationScope(topic), "group:oc_chat");
  assert.equal(conversationScope(topic, "topic"), "topic:oc_chat:omt_topic");
});

test("normalizes bot-added event", () => {
  const added = normalizeBotAddedEvent({
    header: { event_id: "evt_1", create_time: "1796541600000" },
    event: { chat_id: "oc_chat" },
  });
  assert.deepEqual(added, {
    eventId: "evt_1",
    chatId: "oc_chat",
    createTime: "1796541600000",
  });
});

test("uses one scope per private chat", () => {
  const message = normalizeFeishuEvent(event({ chat_type: "p2p" }));
  assert.equal(conversationScope(message), "dm:oc_chat");
});

test("only treats a group message addressed when it mentions this bot", () => {
  const raw = event({
    mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
    content: JSON.stringify({ text: "@_user_1 看下这个问题" }),
  });
  const addressed = normalizeFeishuEvent(raw, "ou_bot");
  const ignored = normalizeFeishuEvent(raw, "ou_other_bot");
  assert.equal(addressed.addressed, true);
  assert.equal(addressed.text, "看下这个问题");
  assert.equal(ignored.addressed, false);
});

test("extracts an image key", () => {
  const image = normalizeFeishuEvent(event({
    chat_type: "p2p",
    message_type: "image",
    content: JSON.stringify({ image_key: "img_1" }),
  }));
  assert.equal(image.messageType, "image");
  assert.equal(image.imageKey, "img_1");
});

test("extracts text and an image from a rich post", () => {
  const post = normalizeFeishuEvent(event({
    chat_type: "p2p",
    message_type: "post",
    content: JSON.stringify({
      zh_cn: {
        title: "问题",
        content: [[
          { tag: "text", text: "页面报错了" },
          { tag: "img", image_key: "img_post" },
        ]],
      },
    }),
  }));
  assert.equal(post.text, "页面报错了");
  assert.equal(post.imageKey, "img_post");
});

test("normalizes messages returned by Feishu history APIs", () => {
  const message = normalizeFeishuMessage({
    message_id: "om_history",
    chat_id: "oc_chat",
    parent_id: "om_parent",
    msg_type: "image",
    create_time: "1796541600000",
    sender: { id: "ou_user", sender_type: "user", sender_name: "松针" },
    body: { content: JSON.stringify({ image_key: "img_history" }) },
  });
  assert.deepEqual(message, {
    messageId: "om_history",
    chatId: "oc_chat",
    senderId: "ou_user",
    senderName: "松针",
    senderType: "user",
    rootId: undefined,
    parentId: "om_parent",
    threadId: undefined,
    createTime: "1796541600000",
    messageType: "image",
    imageKey: "img_history",
    deleted: false,
    text: "[图片]",
  });
});

test("detects supported image bytes instead of trusting headers", () => {
  assert.equal(detectImageMimeType(Buffer.from("89504e470d0a1a0a", "hex")), "image/png");
  assert.equal(detectImageMimeType(Buffer.from("ffd8ff00", "hex")), "image/jpeg");
  assert.equal(detectImageMimeType(Buffer.from("not-an-image")), undefined);
});
