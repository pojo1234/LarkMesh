import assert from "node:assert/strict";
import test from "node:test";
import { Readable } from "node:stream";
import { FeishuGateway } from "../packages/core/src/channels/feishu/client.js";
import {
  normalizeBotAddedEvent,
  normalizeFeishuEvent,
  normalizeFeishuMessage,
  parseFeishuSelection,
} from "../packages/core/src/channels/feishu/events.js";
import { conversationScope, detectImageMimeType, readLimitedStream } from "../packages/core/src/channels/channel.js";

/** 生成群消息回调，可单独覆盖消息类型与内容。 */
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

test("飞书单选按钮使用 DoFinch 回调，兼容旧按钮并校验选择人", async () => {
  const gateway = new FeishuGateway({ enabled: true, appId: "test", appSecret: "test", maxImageBytes: 1024 });
  let content = "";
  Object.assign(gateway, { requestBot: async (_method: string, _url: string, _params: unknown, data: {content: string}) => {
    content = data.content;
  } });
  await gateway.sendSelection(
    { platform: "feishu", chatId: "c", chatType: "group", messageId: "m", scope: "group:c" },
    { id: "card", question: "选择", options: [{ token: "card:1", label: "A" }] },
  );
  const { value } = JSON.parse(content).body.elements[1].behaviors[0];
  assert.deepEqual(value, { dofinch_selection: "card:1" });
  const operator = { open_id: "owner" };
  const expected = { userId: "owner", token: "card:1" };
  assert.deepEqual(parseFeishuSelection({ operator, action: { value } }), expected);
  assert.deepEqual(parseFeishuSelection({ event: { operator, action: { value: { larkmesh_selection: "card:1" } } } }), expected);
  assert.equal(parseFeishuSelection({ action: { value } }), undefined);
  gateway.stop();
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
  assert.deepEqual(image.imageKeys, ["img_1"]);
});

test("飞书富文本消息按出现顺序保留全部图片", () => {
  const post = normalizeFeishuEvent(event({
    chat_type: "p2p",
    message_type: "post",
    content: JSON.stringify({
      zh_cn: {
        title: "问题",
        content: [[
          { tag: "text", text: "页面报错了" },
          { tag: "img", image_key: "img_post" },
          { tag: "img", image_key: "img_second" },
        ]],
      },
    }),
  }));
  assert.equal(post.text, "页面报错了");
  assert.deepEqual(post.imageKeys, ["img_post", "img_second"]);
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
    parentId: "om_parent",
    createTime: "1796541600000",
    messageType: "image",
    imageKeys: ["img_history"],
    deleted: false,
    text: "[图片]",
  });
});

test("detects supported image bytes instead of trusting headers", () => {
  assert.equal(detectImageMimeType(Buffer.from("89504e470d0a1a0a", "hex")), "image/png");
  assert.equal(detectImageMimeType(Buffer.from("ffd8ff00", "hex")), "image/jpeg");
  assert.equal(detectImageMimeType(Buffer.from("not-an-image")), undefined);
});

test("文件流按累计字节限制大小，超限时释放 Node 和 Web 流", async () => {
  const parts = [Buffer.from("ab"), Buffer.from("cd")];
  assert.equal((await readLimitedStream(Readable.from(parts), 4)).toString(), "abcd");
  const nodeStream = Readable.from(parts);
  await assert.rejects(readLimitedStream(nodeStream, 3), /超过 3 字节/);
  assert.ok(nodeStream.destroyed);
  let cancelled = false;
  const webStream = new ReadableStream<Uint8Array>({
    /** 保持流未结束，确认超限会主动通知上游停止。 */
    start(controller) { for (const part of parts) controller.enqueue(part); },
    /** 记录异步迭代提前退出引发的取消。 */
    cancel() { cancelled = true; },
  });
  await assert.rejects(readLimitedStream(webStream, 3, "附件超限"), /附件超限/);
  assert.ok(cancelled);
  assert.equal(webStream.locked, false);
});

test("飞书业务错误与 SDK 异常保留错误码，不回传请求凭据", async () => {
  const gateway = new FeishuGateway({ enabled: true, appId: "test", appSecret: "test", maxImageBytes: 1024 });
  const data = { code: 403, msg: "无权限" };
  Object.assign(gateway, { sdk: {
    /** 模拟 SDK 携带请求头的异常对象。 */
    async request() { throw { config: { authorization: "secret" }, response: { data } }; },
    im: { v1: { message: { get: async () => data } } },
  } });
  await assert.rejects(gateway.requestBot("GET", "/test"), { message: "飞书机器人操作失败: 403 无权限" });
  await assert.rejects(gateway.getMessage("id"), { message: "读取飞书消息失败: 403 无权限" });
});

test("飞书客户端在创建时拒绝未启用或无凭据的配置", () => {
  assert.throws(() => new FeishuGateway({ enabled: false, maxImageBytes: 1024 }), /未启用/);
  assert.throws(() => new FeishuGateway({ enabled: true, maxImageBytes: 1024 }), /凭据/);
});

test("飞书长卡片保留分段回执，定时话题必须回复根消息", async () => {
  const gateway = new FeishuGateway({ enabled: true, appId: "test", appSecret: "test", maxImageBytes: 1024 });
  const requests: Array<{ data: { uuid?: string; reply_in_thread?: boolean }; path?: { message_id: string } }> = [];
  const capture = async (request: typeof requests[number]) => {
    requests.push(request);
    return { code: 0, data: { message_id: `om_${requests.length}`, thread_id: "thread" } };
  };
  Object.assign(gateway, { sdk: { im: { v1: { message: { create: capture, reply: capture } } } } });
  const answer = { kind: "answer" as const, text: "分".repeat(6001) };
  const sent = await gateway.sendTo("chat_id", "group", answer, "call");
  assert.deepEqual(sent.messageIds, ["om_1", "om_2"]);
  assert.equal(sent.threadId, "thread");
  assert.deepEqual(requests.map((item) => item.data.uuid), ["call-0", "call-1"]);
  const result = await gateway.sendScheduled({ chatId: "group", rootMessageId: "root" }, answer);
  assert.deepEqual(result.messageIds, ["om_3", "om_4"]);
  assert.ok(requests.slice(2).every((item) => item.path?.message_id === "root" && item.data.reply_in_thread));
  gateway.stop();
  await assert.rejects(gateway.sendTo("chat_id", "group", answer), /连接已关闭/);
  assert.equal(requests.length, 4);
});

test("飞书实时与历史消息共用富文本解析，异常内容只在历史中降级", () => {
  const content = JSON.stringify({ zh_cn: { content: [[{ tag: "text", text: "订单" }, { tag: "img", image_key: "a" }]] } });
  const live = normalizeFeishuEvent(event({ message_type: "post", content }));
  const history = normalizeFeishuMessage({ message_id: "m", msg_type: "post", body: { content } });
  assert.equal(live.text, "订单");
  assert.equal(history.text, live.text);
  assert.deepEqual(history.imageKeys, live.imageKeys);
  assert.throws(() => normalizeFeishuEvent(event({ content: "{" })), /有效 JSON/);
  assert.match(normalizeFeishuMessage({ message_id: "m", msg_type: "post", body: { content: "{" } }).text, /无法解析/);
});

test("飞书 post 的独立附件和内嵌图片分别保留，历史正文只列文件名", () => {
  const post = {
    content: [[{ tag: "text", text: "看附件" }, { tag: "img", image_key: "inline" }]],
    files: [
      { file_key: "key1", file_name: "图.png", is_folder: false },
      { file_key: "key2", file_name: "表.csv" },
      { file_key: "key2", file_name: "表.csv" },
      { file_key: "directory", is_folder: true }, {},
    ],
  };
  for (const data of [post, { zh_cn: post }, { zh_cn: { content: post.content }, files: post.files }]) {
    const content = JSON.stringify(data);
    const live = normalizeFeishuEvent(event({ message_type: "post", content }));
    const history = normalizeFeishuMessage({ message_id: "m", msg_type: "post", body: { content } });
    assert.deepEqual(live.files, [{ key: "key1", name: "图.png" }, { key: "key2", name: "表.csv" }]);
    assert.deepEqual(history.files, live.files);
    assert.deepEqual(live.imageKeys, ["inline"]);
    assert.equal(live.text, "看附件");
    assert.equal(history.text, "看附件\n[文件：图.png]\n[文件：表.csv]");
  }
});
