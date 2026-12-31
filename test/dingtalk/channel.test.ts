import { mockDingtalkSdk } from "./sdk.js";
import { loadLegacyConfig as loadConfig } from "../../scripts/legacy-config.js";
import assert from "node:assert/strict";
import test from "node:test";

import { cardComponents, cardMessages, parseDingtalkSelection } from "../../packages/core/src/channels/dingtalk/cards.js";
import { DingtalkGateway } from "../../packages/core/src/channels/dingtalk/client.js";
import { scopeKey } from "../../packages/core/src/channels/channel.js";
import { normalizeDingtalkMessage } from "../../packages/core/src/channels/dingtalk/events.js";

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

test("钉钉定时任务使用稳定会话目标，且校验机器人所属范围", async (t) => {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const respond: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push({ path, body: JSON.parse(String(init?.body)) });
    return Response.json(path.endsWith("/accessToken")
      ? { accessToken: "test-token", expireIn: 7200 }
      : { processQueryKey: `receipt-${calls.length}` });
  };
  mockDingtalkSdk(t, respond);
  const gateway = new DingtalkGateway(config, respond);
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

test("钉钉附件下载使用 downloadCode，回传文件使用原生媒体消息", async (t) => {
  const calls: string[] = [];
  const respond: typeof fetch = async (input, init) => {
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
    if (url.pathname === "/media/upload") {
      assert.equal(url.searchParams.get("access_token"), "test-token");
      assert.ok(init?.body instanceof FormData);
      assert.equal(url.searchParams.get("type"), "file");
      return Response.json({ media_id: "media-1" });
    }
    const sent = JSON.parse(String(init?.body));
    assert.equal(sent.msgKey, "sampleFile");
    assert.deepEqual(JSON.parse(sent.msgParam), { mediaId: "media-1", fileName: "out.csv", fileType: "csv" });
    return Response.json({ processQueryKey: "receipt" });
  };
  mockDingtalkSdk(t, respond);
  const gateway = new DingtalkGateway(config, respond);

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

test("钉钉图片优先使用标准下载码，换链失败时才尝试图片下载码", async (t) => {
  for (const primaryFails of [false, true]) {
    const codes: string[] = [];
    const respond: typeof fetch = async (input, init) => {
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
    };
    const transport = mockDingtalkSdk(t, respond);
    const gateway = new DingtalkGateway(config, respond);
    const message = normalizeDingtalkMessage({
      ...base, conversationType: "1", msgtype: "richText",
      content: { richText: [{ text: "看图" }, { downloadCode: "standard", pictureDownloadCode: "alternate" }] },
    });
    assert.equal(message?.text, "看图");
    assert.equal(message?.imageKeys?.length, 1);
    assert.ok(message?.imageKeys?.[0]);
    const image = await gateway.downloadImage(message.messageId, message.imageKeys[0]);
    assert.equal(image.mimeType, "image/png");
    transport.mock.restore();
    assert.deepEqual(codes, primaryFails ? ["standard", "alternate"] : ["standard"]);
  }
});

test("钉钉长回复和多行内容使用普通消息，短答仍复用卡片", () => {
  const gateway = new DingtalkGateway(config);
  assert.ok(gateway.fitsReplyCard("已完成"));
  assert.ok(!gateway.fitsReplyCard("开始\n第一行\n第二行\n结束"));
  assert.ok(!gateway.fitsReplyCard("长".repeat(60)));
});

test("仅复用同企业同员工同账号的 Stream 身份，正文和引用都不能覆盖", async (t) => {
  mockDingtalkSdk(t, async () => Response.json({ accessToken: "test" }));
  const gateway = new DingtalkGateway(config, async () => Response.json({ errcode: 88 }));
  let receive!: (frame: unknown) => void;
  Object.assign(gateway, { stream: {
    registerCallbackListener(_topic: string, cb: typeof receive) { receive ??= cb; },
    socketCallBackResponse() {}, async connect() {}, disconnect() {},
  } });
  const results: Promise<string>[] = [];
  gateway.start({
    onMessage: async (message) => {
      results.push(gateway.resolveOperatorId(message.senderOpenId, message.messageId).catch((e) => e.message));
    },
    onWelcome: async () => {}, onSelection: () => "unavailable",
  });
  const emit = (msgId: string, data = {}) => receive({ headers: { messageId: msgId }, data: JSON.stringify({
    ...base, msgId, msgtype: "text", text: { content: "测试", senderUnionId: "untrusted" },
    conversationType: "1", senderCorpId: "tenant", chatbotCorpId: "tenant", ...data,
  }) });
  emit("a", { conversationType: "2", conversationId: "cid", isInAtList: true, senderUnionId: "actor" });
  emit("b");
  emit("c", { senderId: "other" });
  emit("d", { senderStaffId: "other" });
  emit("e", { senderCorpId: "other" });
  const ids = await Promise.all(results);
  assert.deepEqual(ids.slice(0, 2), ["actor", "actor"]);
  assert.equal(ids.length, 5);
  for (const error of ids.slice(2)) assert.match(error, /权限.*88/);
  gateway.stop();
});

test("钉钉兼容 Stream 包装的按钮事件并拒绝冲突选项", () => {
  const payload = { userId: "staff", outTrackId: "card",
    value: JSON.stringify({ cardPrivateData: { actionIds: ["lmsel:card:1"] } }),
    content: { cardPrivateData: { params: { actionData: JSON.stringify({ a2uiAction: { name: "lmsel:card:1" } }) } } },
  };
  assert.equal(parseDingtalkSelection(payload)?.token, "card:1");
  assert.equal(parseDingtalkSelection({ ...payload, value: undefined })?.token, "card:1");
  assert.equal(parseDingtalkSelection({ ...payload, value: { event: { context: { actionId: "lmsel:card:0" } } } }), undefined);
  assert.equal(parseDingtalkSelection({ ...payload, outTrackId: "wrong" }), undefined);
});

test("桌面钉钉单选回调的 value 和 content 均包含 a2uiEvent.action.context", () => {
  const action = { name: "larkmesh_selection", context: { actionId: "lmsel:card:1" }, surfaceId: "card", sourceComponentId: "choice-1" };
  const payload = JSON.stringify({ a2uiEvent: { action, version: "v1.0" } });
  const click = { outTrackId: "card", userId: "staff", value: payload, content: payload };
  assert.deepEqual(parseDingtalkSelection(click), { cardId: "card", token: "card:1", userId: "staff" });
  assert.equal(parseDingtalkSelection({ ...click, outTrackId: "other" }), undefined);
});

test("钉钉 SDK 使用 HTTPS，单聊和群聊卡片保留回调及投递配置，检查每个目标", async (t) => {
  const requests: Array<{ url: URL; method?: string; data: Record<string, unknown>; token: string | null }> = [];
  let deliver = true;
  const transport = mockDingtalkSdk(t, async (input, init) => {
    const url = new URL(String(input));
    const token = new Headers(init?.headers).get("x-acs-dingtalk-access-token");
    requests.push({ url, method: init?.method, data: JSON.parse(String(init?.body)), token });
    if (url.pathname.endsWith("/accessToken")) return Response.json({ accessToken: "token" });
    return Response.json({ success: true, result: { deliverResults: [{ success: deliver }] } });
  });
  const gateway = new DingtalkGateway(config);
  const select = (chatType: string) => gateway.sendSelection!({
    platform: "dingtalk", chatId: "target", chatType, senderOpenId: "user", scope: "scope", messageId: "event",
  }, { id: "card", question: "选颜色", options: [{ label: "蓝色", token: "card:0" }] });
  await Promise.all([select("group"), select("p2p")]);
  await gateway.finishSelection("card", true);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(r => r.url.origin === "https://api.dingtalk.com"));
  assert.equal(requests[0]?.token, null);
  assert.deepEqual(requests[0]?.data, { appKey: "app", appSecret: "test-secret" });
  assert.ok(requests.slice(1).every(r => r.token === "token"));
  for (const [index, type] of ["Group", "Robot"].entries()) {
    const { url, data, method } = requests[index + 1]!;
    assert.equal(url.pathname, "/v1.0/card/ai/instances/createAndDeliver");
    assert.equal(method, "POST");
    assert.equal(data.callbackType, "STREAM");
    assert.equal(data.openSpaceId, `dtv1.card//im_${type.toLowerCase()}.target`);
    assert.deepEqual(data[`im${type}OpenDeliverModel`], { robotCode: "app" });
    assert.deepEqual(data[`im${type}OpenSpaceModel`], { supportForward: false });
    assert.match(JSON.stringify(data.a2uiMessages), /dfsel:card:0/);
    assert.match(JSON.stringify(data.a2uiMessages), /dofinch_selection/);
  }
  assert.equal(requests[3]?.method, "PUT");
  assert.equal(requests[3]?.url.pathname, "/v1.0/card/ai/instances/update");
  assert.equal(requests[3]?.data.flowStatus, "CONFIRMED");
  assert.doesNotMatch(JSON.stringify(requests[3]?.data.a2uiMessages), /(?:df|lm)sel:/);
  deliver = false;
  await assert.rejects(select("group"), /未投递成功/);
  assert.equal(transport.mock.callCount(), 5);
});

test("SDK 令牌获取失败可重新申请，消息发送失败不自动重试，拒绝关闭后的投递", async (t) => {
  let tokens = 0;
  let deliveries = 0;
  const transport = mockDingtalkSdk(t, async (url) => {
    if (String(url).endsWith("/accessToken")) {
      tokens++;
      return tokens === 1 ? Response.json({ code: "InvalidApp", message: "test-secret" }, { status: 401 })
        : Response.json({ accessToken: "token", expireIn: 3600 });
    }
    deliveries++;
    if (deliveries === 1) return Response.json({ code: "Unavailable" }, { status: 503 });
    return Response.json({ processQueryKey: "receipt", invalidStaffIdList: ["staff"] });
  });
  const gateway = new DingtalkGateway(config);
  const send = () => gateway.sendTo({ kind: "dm", id: "staff" }, { kind: "answer", text: "测试" });
  await assert.rejects(send(), (error: Error) => {
    assert.match(error.message, /401.*InvalidApp/);
    assert.doesNotMatch(error.message, /test-secret/);
    return true;
  });
  await assert.rejects(send(), /503.*Unavailable/);
  assert.equal(deliveries, 1);
  await assert.rejects(send(), /无法向该员工投递/);
  assert.equal(tokens, 2);
  gateway.stop();
  await assert.rejects(send(), /连接已关闭/);
  assert.equal(transport.mock.callCount(), 4);
});
