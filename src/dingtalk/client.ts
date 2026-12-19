import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from "dingtalk-stream";
import type { SelectionCard } from "../interaction/selection.js";
import { cardComponents, cardMessages, parseDingtalkSelection } from "./cards.js";
import type { Channel } from "../conversation/channel.js";
import type { Config } from "../config.js";
import type { OutboundMessage } from "../feishu/cards.js";
import type { IncomingMessage } from "../feishu/types.js";
import type { ScheduledDeliveryTarget } from "../scheduled/types.js";
import { dingtalkScope, normalizeDingtalkMessage, pictureDownloadCodes, type DingtalkTarget } from "./events.js";

const API = "https://api.dingtalk.com";
const LEGACY_API = "https://oapi.dingtalk.com";
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

type Payload = Record<string, unknown>;

/** SDK 的退避计时器可能在断开后触发，关闭时禁止再拨号。 */
class RestartableDingtalkStream extends DWClient {
  private stopped = false;

  override async connect(): Promise<void> {
    if (!this.stopped) await super.connect();
  }

  override async _connect(): Promise<void> {
    if (!this.stopped) await super._connect();
  }

  override disconnect(): void {
    this.stopped = true;
    super.disconnect();
  }
}

export class DingtalkGateway implements Channel {
  readonly platform = "dingtalk" as const;
  readonly robotCode: string;
  readonly updateReplyCard?: Channel["updateReplyCard"];
  private readonly stream: DWClient;
  private readonly targets = new Map<string, DingtalkTarget>();
  private token?: { value: string; expiresAt: number };
  private tokenRequest?: Promise<string>;
  private legacyToken?: { value: string; expiresAt: number };
  private legacyTokenRequest?: Promise<string>;
  private started = false;

  constructor(
    private readonly config: Config["dingtalk"],
    private readonly request: typeof fetch = fetch,
  ) {
    if (!config.clientId || !config.clientSecret) throw new Error("缺少钉钉应用凭据");
    this.robotCode = config.robotCode || config.clientId;
    this.stream = new RestartableDingtalkStream({ clientId: config.clientId, clientSecret: config.clientSecret });
    if (config.cardsEnabled) {
      this.updateReplyCard = async (messageId, text, cardId) => {
        const target = this.targets.get(messageId);
        if (!target) throw new Error("钉钉卡片目标已失效");
        if (cardId) {
          await this.updateCard(cardId, text, "PROCESSING");
          return cardId;
        }
        const id = randomUUID();
        await this.createCard(target, id, text);
        return id;
      };
    }
    this.stream.on("error", () => console.warn("钉钉 Stream 连接发生错误"));
  }

  get isConnected(): boolean { return this.stream.connected; }

  start(
    onMessage: (message: IncomingMessage) => Promise<void>,
    onSelection?: (userId: string, token: string) => "selected" | "forbidden" | "unavailable",
  ): void {
    if (this.started) return;
    this.started = true;
    this.stream.registerCallbackListener(TOPIC_ROBOT, (frame) => {
      this.stream.socketCallBackResponse(frame.headers.messageId, { success: true });
      let message: IncomingMessage | undefined;
      try {
        message = normalizeDingtalkMessage(JSON.parse(frame.data));
      } catch {
        console.warn("钉钉消息格式无效");
      }
      if (!message?.addressed || this.targets.has(message.messageId)) return;
      const { messageId, chatId, chatType } = message;
      this.targets.set(messageId, { id: chatId, kind: chatType === "p2p" ? "dm" : "group" });
      void onMessage(message).catch((error: unknown) => {
        console.error("钉钉消息处理失败", { messageId, error });
      }).finally(() => this.targets.delete(messageId));
    });
    if (this.config.cardsEnabled && onSelection) this.stream.registerCallbackListener(TOPIC_CARD, (frame) => {
      this.stream.socketCallBackResponse(frame.headers.messageId, { success: true });
      try {
        const payload = JSON.parse(frame.data);
        const click = parseDingtalkSelection(payload);
        if (!click) console.warn("钉钉单选回调缺少有效选项", Object.keys(payload));
        if (click && onSelection(click.userId, click.token) === "selected") {
          void this.updateCard(click.cardId, "已收到选择", "CONFIRMED").catch(() => {
            console.warn("钉钉单选卡片未能更新");
          });
        }
      } catch {
        console.warn("钉钉卡片回调格式无效");
      }
    });
    void this.stream.connect().catch(() => console.warn("钉钉 Stream 连接失败"));
  }

  stop(): void {
    if (!this.started) return;
    this.stream.disconnect();
    this.targets.clear();
  }

  async finalizeReplyCard(cardId: string, text: string): Promise<void> {
    await this.updateCard(cardId, text, "FINISH");
  }

  async publishSelection(target: DingtalkTarget, card: SelectionCard): Promise<void> {
    await this.createCard(target, card.id, card.question, card);
  }

  private async createCard(target: DingtalkTarget, id: string, text: string, selection?: SelectionCard) {
    const group = target.kind === "group";
    await this.cardRequest("/v1.0/card/ai/instances/createAndDeliver", {
      outTrackId: id,
      openSpaceId: `dtv1.card//${group ? "im_group" : "im_robot"}.${target.id}`,
      protocolVersion: "1.0",
      flowStatus: selection ? "CONFIRMING" : "PROCESSING",
      a2uiMessages: cardMessages(id, cardComponents(text, selection), true),
      summary: Array.from(text).slice(0, 60).join(""),
      callbackType: "STREAM",
      ...(group ? {
        imGroupOpenSpaceModel: { supportForward: false },
        imGroupOpenDeliverModel: { robotCode: this.robotCode },
      } : {
        imRobotOpenSpaceModel: { supportForward: false },
        imRobotOpenDeliverModel: { robotCode: this.robotCode },
      }),
    }, "POST");
  }

  private async updateCard(id: string, text: string, status: "PROCESSING" | "FINISH" | "CONFIRMED") {
    await this.cardRequest("/v1.0/card/ai/instances/update", {
      outTrackId: id,
      outUpdateId: randomUUID(),
      flowStatus: status,
      a2uiMessages: cardMessages(id, cardComponents(text), false),
    }, "PUT");
  }

  private async cardRequest(path: string, data: Payload, method: "POST" | "PUT") {
    const response = await this.requestApi(path, data, method);
    const result = response.result as { deliverResults?: Array<{ success?: boolean }> } | undefined;
    if (response.success !== true || result?.deliverResults?.some((item) => item.success !== true)) {
      throw new Error("钉钉 AI 卡片未投递成功，请检查应用权限");
    }
  }

  async reply(messageId: string, message: OutboundMessage): Promise<void> {
    const target = this.targets.get(messageId);
    if (!target) throw new Error("钉钉回复目标已失效");
    await this.sendTo(target, message);
  }

  async sendScheduled(target: ScheduledDeliveryTarget, message: OutboundMessage) {
    const kind = target.scope === dingtalkScope(this.robotCode, { id: target.chatId, kind: "dm" })
      ? "dm" : "group";
    if (target.channel !== "dingtalk" || target.scope !== dingtalkScope(this.robotCode, { id: target.chatId, kind })) {
      throw new Error("钉钉定时任务目标与当前机器人不匹配");
    }
    return this.sendTo({ id: target.chatId, kind }, message);
  }

  async sendTo(target: DingtalkTarget, message: OutboundMessage) {
    const text = message.title ? `${message.title}\n\n${message.text}` : message.text;
    const chars = Array.from(text);
    const messageIds: string[] = [];
    for (let offset = 0; offset < chars.length; offset += 1600) {
      const result = await this.sendRobotMessage(target, "sampleText", {
        content: chars.slice(offset, offset + 1600).join(""),
      });
      messageIds.push(result.messageId);
    }
    if (!messageIds[0]) throw new Error("钉钉消息内容为空");
    return { messageId: messageIds[0], messageIds };
  }

  async sendAttachment(target: DingtalkTarget, kind: "file" | "image", name: string, data: Buffer) {
    const uploadUrl = new URL("/media/upload", LEGACY_API);
    uploadUrl.searchParams.set("access_token", await this.getLegacyToken());
    uploadUrl.searchParams.set("type", kind);
    const form = new FormData();
    form.set("media", new Blob([Uint8Array.from(data)]), name);
    const uploaded = await this.json(uploadUrl, { method: "POST", body: form });
    if (typeof uploaded.media_id !== "string") throw new Error("钉钉未返回媒体 ID");
    return kind === "image"
      ? this.sendRobotMessage(target, "sampleImageMsg", { photoURL: uploaded.media_id })
      : this.sendRobotMessage(target, "sampleFile", {
        mediaId: uploaded.media_id, fileName: name, fileType: extname(name).slice(1),
      });
  }

  private async resolveAttachment(key: string) {
    const resolved = await this.requestApi("/v1.0/robot/messageFiles/download", {
      robotCode: this.robotCode,
      downloadCode: key,
    });
    if (typeof resolved.downloadUrl !== "string") throw new Error("钉钉未返回附件下载地址");
    return resolved.downloadUrl;
  }

  async downloadAttachment(_messageId: string, key: string) {
    return this.fetchAttachment(await this.resolveAttachment(key));
  }

  private async fetchAttachment(downloadUrl: string) {
    let url: URL;
    try {
      url = new URL(downloadUrl);
    } catch {
      throw new Error("钉钉附件地址格式无效");
    }
    if (url.username || url.password) throw new Error("钉钉附件地址含有登录凭据");
    // 旧版媒体链接可能使用 HTTP。通过 HTTPS 请求同一地址，保留签名参数。
    if (url.protocol === "http:") url.protocol = "https:";
    if (url.protocol !== "https:") throw new Error("钉钉附件地址协议不受支持");
    const response = await this.request(url, { signal: AbortSignal.timeout(20_000) }).catch(() => {
      throw new Error("钉钉附件下载失败");
    });
    if (!response.ok || !response.body) throw new Error(`钉钉附件下载失败，HTTP ${response.status}`);
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_DOWNLOAD_BYTES) throw new Error("钉钉附件超过 10 MB");
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    const lastPath = url.pathname.split("/").at(-1);
    return { data: Buffer.concat(chunks, size), filename: lastPath?.includes(".") ? lastPath : undefined };
  }

  async downloadImage(_messageId: string, key: string) {
    const [primary, alternate] = pictureDownloadCodes(key);
    const downloadUrl = await this.resolveAttachment(primary!).catch((error: unknown) => {
      if (!alternate) throw error;
      return this.resolveAttachment(alternate);
    });
    const { data } = await this.fetchAttachment(downloadUrl);
    const mimeType = data.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) ? "image/png"
      : data.subarray(0, 4).toString() === "RIFF" && data.subarray(8, 12).toString() === "WEBP" ? "image/webp"
      : data.subarray(0, 3).toString() === "GIF" ? "image/gif"
      : data.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex")) ? "image/jpeg" : undefined;
    if (!mimeType) throw new Error("钉钉图片格式不受支持");
    return { type: "image" as const, data: data.toString("base64"), mimeType };
  }

  private async sendRobotMessage(target: DingtalkTarget, msgKey: string, params: Payload) {
    const path = target.kind === "group" ? "groupMessages/send" : "oToMessages/batchSend";
    const result = await this.requestApi(`/v1.0/robot/${path}`, {
      robotCode: this.robotCode,
      ...(target.kind === "group" ? { openConversationId: target.id } : { userIds: [target.id] }),
      msgKey,
      msgParam: JSON.stringify(params),
    });
    if (Array.isArray(result.invalidStaffIdList) && result.invalidStaffIdList.includes(target.id)) {
      throw new Error("钉钉机器人无法向该员工投递");
    }
    if (Array.isArray(result.flowControlledStaffIdList) && result.flowControlledStaffIdList.includes(target.id)) {
      throw new Error("钉钉机器人发送已被限流");
    }
    if (typeof result.processQueryKey !== "string" || !result.processQueryKey) {
      throw new Error("钉钉未返回投递受理回执");
    }
    return { messageId: result.processQueryKey };
  }

  private async getToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt) return this.token.value;
    this.tokenRequest ??= this.json(new URL("/v1.0/oauth2/accessToken", API), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: this.config.clientId, appSecret: this.config.clientSecret }),
    }).then((result) => {
      if (typeof result.accessToken !== "string" || !result.accessToken) throw new Error("钉钉未返回访问凭据");
      const expiresIn = typeof result.expireIn === "number" ? result.expireIn : 7200;
      this.token = { value: result.accessToken, expiresAt: Date.now() + Math.max(0, expiresIn - 60) * 1000 };
      return this.token.value;
    }).finally(() => { this.tokenRequest = undefined; });
    return this.tokenRequest;
  }

  /** 获取传统接口的企业应用凭据，供媒体和通讯录共享。 */
  private async getLegacyToken(): Promise<string> {
    if (this.legacyToken && Date.now() < this.legacyToken.expiresAt) return this.legacyToken.value;
    this.legacyTokenRequest ??= (async () => {
      const url = new URL("/gettoken", LEGACY_API);
      url.searchParams.set("appkey", this.config.clientId!);
      url.searchParams.set("appsecret", this.config.clientSecret!);
      const result = await this.json(url);
      if (typeof result.access_token !== "string" || !result.access_token) throw new Error("钉钉未返回应用访问凭据");
      const expires = typeof result.expires_in === "number" ? result.expires_in : 7200;
      this.legacyToken = { value: result.access_token, expiresAt: Date.now() + Math.max(0, expires - 60) * 1000 };
      return this.legacyToken.value;
    })().finally(() => { this.legacyTokenRequest = undefined; });
    return this.legacyTokenRequest;
  }

  async requestDirectory(path: "/topapi/v2/department/listsub" | "/topapi/v2/department/get" | "/topapi/v2/user/list" | "/topapi/v2/user/get", data: Payload) {
    const url = new URL(path, LEGACY_API);
    url.searchParams.set("access_token", await this.getLegacyToken());
    const response = await this.json(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    if (response.errcode !== 0 || response.result === undefined) throw new Error(`钉钉通讯录未返回查询结果：${path}`);
    return response.result;
  }

  async resolveOperatorId(staffId: string): Promise<string> {
    const user = await this.requestDirectory("/topapi/v2/user/get", { userid: staffId }) as { unionid?: unknown };
    if (typeof user?.unionid !== "string" || !user.unionid) throw new Error("未能获取当前发起人的钉钉 Union ID");
    return user.unionid;
  }

  async requestApi(path: string, data: Payload, method = "POST", query?: Record<string, string>): Promise<Payload> {
    const url = new URL(path, API);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    return this.json(url, {
      method,
      headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": await this.getToken() },
      ...(method === "GET" ? {} : { body: JSON.stringify(data) }),
    });
  }

  private async json(url: URL, options: RequestInit = {}): Promise<Payload> {
    const response = await this.request(url, { ...options, signal: AbortSignal.timeout(20_000) }).catch(() => {
      throw new Error(`钉钉接口连接失败：${url.pathname}`);
    });
    const result = await response.json().catch(() => ({})) as Payload;
    if (!response.ok || (typeof result.errcode === "number" && result.errcode !== 0)) {
      const requestId = result.requestId ?? result.requestid ?? result.request_id ?? response.headers.get("x-acs-request-id");
      const trace = typeof requestId === "string" && /^[a-z0-9_-]{1,128}$/i.test(requestId)
        ? `，请求 ID ${requestId}`
        : "";
      throw new Error(`钉钉接口失败：${url.pathname}，HTTP ${response.status}，错误码 ${String(result.code ?? result.errcode ?? "unknown")}${trace}`);
    }
    return result;
  }
}
