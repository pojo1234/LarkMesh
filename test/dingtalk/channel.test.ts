import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../../src/config.js";
import { cardComponents, cardMessages, parseDingtalkSelection } from "../../src/channels/dingtalk/cards.js";
import { DingtalkGateway } from "../../src/channels/dingtalk/client.js";
import { scopeKey } from "../../src/channels/channel.js";
import { normalizeDingtalkMessage } from "../../src/channels/dingtalk/events.js";

const config = { enabled: true, clientId: "app", clientSecret: "test-secret", cardsEnabled: true };
const base = { msgId: "msg", senderStaffId: "staff", senderId: "opaque", chatbotUserId: "bot" };

test("钉钉单聊取员工 ID，群聊正确识别 @ 和多图顺序", () => {
  const dm = normalizeDingtalkMessage({ ...base, conversationType: "1", msgtype: "text", text: { content: "你好" } });
  assert.equal(dm?.chatId, "staff");
  assert.equal(dm?.addressed, true);
  const group = normalizeDingtalkMessage({
    ...base, conversationType: "2", conversationId: "cid",
    msgtype: "richText", atUsers: [{ dingtalkId: "bot" }],
    content: { richText: [{ text: "比较图片" }, { pictureDownloadCode: "1" }, { pictureDownloadCode: "2" }] },
  });
  assert.equal(group?.addressed, true);
  assert.deepEqual(group?.imageKeys, ["1", "2"]);
  assert.equal(normalizeDingtalkMessage({ ...base, conversationType: "2", conversationId: "cid" })?.addressed, false);
});

test("钉钉定时任务使用稳定会话目标，且校验机器人所属范围", async () => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const gateway = new DingtalkGateway(config, async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    return Response.json(path.endsWith("/accessToken")
      ? { accessToken: "test-token", expireIn: 7200 }
      : { processQueryKey: `receipt-${calls.length}` });
  });
  const delivery = (id: string, kind: "dm" | "group", bot = "app") => ({
    channel: "dingtalk" as const, chatId: id, scope: scopeKey("dingtalk", bot, kind, id),
  });
  await gateway.sendScheduled(delivery("cid", "group"), { kind: "answer", text: "日报" });
  await gateway.sendScheduled(delivery("staff", "dm"), { kind: "answer", text: "提醒" });
  assert.equal(calls[1]?.path, "/v1.0/robot/groupMessages/send");
  assert.equal(calls[1]?.body.openConversationId, "cid");
  assert.equal(calls[2]?.path, "/v1.0/robot/oToMessages/batchSend");
  assert.deepEqual(calls[2]?.body.userIds, ["staff"]);
  await assert.rejects(gateway.sendScheduled(delivery("cid", "group", "another"), { kind: "answer", text: "日报" }), /不匹配/);
  gateway.stop();
  await assert.rejects(gateway.sendScheduled(delivery("cid", "group"), { kind: "answer", text: "日报" }), /连接已关闭/);
  assert.equal(calls.length, 3);
});

test("钉钉单选卡片只接受对应卡片的回调 token", () => {
  const selection = { id: "card", question: "选一个", options: [{ label: "甲", token: "card:0" }] };
  const components = cardComponents(selection.question, selection);
  assert.equal(cardMessages("card", components, true).length, 3);
  const callback = { outTrackId: "card", userId: "staff", content: JSON.stringify({ actionData: {
    a2uiAction: { context: { actionId: "lmsel:card:0" } },
  } }) };
  assert.deepEqual(parseDingtalkSelection(callback), { cardId: "card", userId: "staff", token: "card:0" });
  assert.equal(parseDingtalkSelection({ ...callback, outTrackId: "different" }), undefined);
});

test("仅启用钉钉才要求填写钉钉凭据", () => {
  const env = { DATABASE_URL: "postgres://localhost/test" };
  assert.equal(loadConfig(env).dingtalk.enabled, false);
  assert.throws(() => loadConfig({ ...env, DINGTALK_ENABLED: "true" }), /DINGTALK_CLIENT_ID/);
});

test("钉钉附件下载使用 downloadCode，回传文件使用原生媒体消息", async () => {
  const calls: string[] = [];
  const gateway = new DingtalkGateway(config, async (input, init) => {
    const url = new URL(String(input));
    calls.push(url.pathname);
    if (url.pathname === "/v1.0/oauth2/accessToken") return Response.json({ accessToken: "test-token" });
    if (url.pathname === "/v1.0/robot/messageFiles/download") {
      assert.deepEqual(JSON.parse(String(init?.body)), { robotCode: "app", downloadCode: "download-code" });
      assert.equal((init?.headers as Record<string, string>)["x-acs-dingtalk-access-token"], "test-token");
      return Response.json({ downloadUrl: "https://example.com/source.csv" });
    }
    if (url.pathname === "/source.csv") {
      assert.equal(init?.headers, undefined);
      return new Response("label,count\nA,1");
    }
    if (url.pathname === "/gettoken") return Response.json({ access_token: "legacy-token" });
    if (url.pathname === "/media/upload") {
      assert.ok(init?.body instanceof FormData);
      assert.equal(url.searchParams.get("type"), "file");
      return Response.json({ media_id: "media-1" });
    }
    const sent = JSON.parse(String(init?.body));
    assert.equal(sent.msgKey, "sampleFile");
    assert.deepEqual(JSON.parse(sent.msgParam), { mediaId: "media-1", fileName: "out.csv", fileType: "csv" });
    return Response.json({ processQueryKey: "receipt" });
  });

  const source = await gateway.downloadAttachment("message", "download-code");
  assert.equal(source.filename, "source.csv");
  assert.equal(source.data.toString(), "label,count\nA,1");
  const sent = await gateway.sendAttachment({ kind: "group", id: "cid" }, "file", "out.csv", source.data);
  assert.equal(sent.messageId, "receipt");
  assert.equal(calls.at(-1), "/v1.0/robot/groupMessages/send");
});

test("钉钉引用可读取文本、图片和文件下载码", () => {
  const input = {
    ...base, conversationType: "1", msgtype: "text",
  };
  const quote = (msgType: string, content: unknown) => normalizeDingtalkMessage({
    ...input,
    text: { content: "帮我分析", repliedMsg: { msgId: "quoted", msgType, content: JSON.stringify(content) } },
  })?.quote;
  assert.equal(quote("text", { content: "原文" })?.text, "原文");
  assert.deepEqual(quote("richText", { richText: [{ text: "截图" }, { pictureDownloadCode: "image" }] })?.imageKeys, ["image"]);
  assert.deepEqual(quote("file", { fileName: "data.csv", downloadCode: "attachment" })?.attachment, {
    kind: "file", key: "attachment", name: "data.csv",
  });
});

test("钉钉图片优先使用标准下载码，换链失败时才尝试图片下载码", async () => {
  for (const primaryFails of [false, true]) {
    const codes: string[] = [];
    const gateway = new DingtalkGateway(config, async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/accessToken")) return Response.json({ accessToken: "token" });
      if (url.pathname.endsWith("/messageFiles/download")) {
        const { downloadCode } = JSON.parse(String(init?.body));
        codes.push(downloadCode);
        if (downloadCode === "standard" && primaryFails) {
          return Response.json({ code: "unknownError" }, { status: 500 });
        }
        return Response.json({ downloadUrl: primaryFails
          ? "http://example.com/image.png?Signature=abc%2Bdef%3D"
          : "https://example.com/image.png" });
      }
      assert.equal(url.pathname, "/image.png");
      assert.equal(url.protocol, "https:");
      assert.equal(url.search, primaryFails ? "?Signature=abc%2Bdef%3D" : "");
      return new Response(Uint8Array.from(Buffer.from("89504e470d0a1a0a", "hex")));
    });
    const message = normalizeDingtalkMessage({
      ...base, conversationType: "1", msgtype: "richText",
      content: { richText: [{ text: "看图" }, { downloadCode: "standard", pictureDownloadCode: "alternate" }] },
    });
    assert.equal(message?.text, "看图");
    assert.equal(message?.imageKeys?.length, 1);
    assert.ok(message?.imageKeys?.[0]);
    const image = await gateway.downloadImage(message.messageId, message.imageKeys[0]);
    assert.equal(image.mimeType, "image/png");
    assert.deepEqual(codes, primaryFails ? ["standard", "alternate"] : ["standard"]);
  }
});
