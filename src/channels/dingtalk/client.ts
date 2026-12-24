/** 对接钉钉 Stream 和开放接口，统一处理机器人凭据、回调和投递。 */
import type { ChannelToolContext, ToolChannel } from "../../tools/tool.js";
import { createDingtalkTools } from "./tools/index.js";
import { readLimitedStream, botScopeKind, detectImageMimeType, type Channel, type ChannelHandlers, type MessageSource, type OutboundMessage, type IncomingMessage } from "../channel.js";
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import { DWClient, TOPIC_CARD, TOPIC_ROBOT } from "dingtalk-stream";
import type { SelectionCard } from "../../interaction/selection.js";
import { cardComponents, cardMessages, parseDingtalkSelection } from "./cards.js";
import type { Config } from "../../config.js";
import type { ScheduledDeliveryTarget } from "../../scheduled/types.js";
import { dingtalkTarget, normalizeDingtalkMessage, pictureDownloadCodes, type DingtalkTarget } from "./events.js";

const API = "https://api.dingtalk.com";
const LEGACY_API = "https://oapi.dingtalk.com";
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

type Payload = Record<string, unknown>;

/** SDK 的退避计时器可能在断开后触发，关闭时禁止再拨号。 */
class RestartableDingtalkStream extends DWClient {
  private stopped = false;

  /** 停用后忽略 SDK 发起的重连。 */
  override async connect(): Promise<void> {
    if (!this.stopped) await super.connect();
  }

  /** 拦截 SDK 内部退避计时器触发的连接。 */
  override async _connect(): Promise<void> {
    if (!this.stopped) await super._connect();
  }

  /** 先标记停用，再释放底层连接。 */
  override disconnect(): void {
    this.stopped = true;
    super.disconnect();
  }
}

/** 维护钉钉 Stream 连接、消息目标和应用凭据，对外提供投递及资源访问能力。 */
export class DingtalkGateway implements Channel, ToolChannel {
  readonly platform = "dingtalk" as const;
  readonly sendSelection?: ToolChannel["sendSelection"];
  /** 会话与定时投递都采用平台实际使用的机器人编码。 */
  readonly botId: string;
  readonly updateReplyCard?: Channel["updateReplyCard"];
  private readonly stream: DWClient;
  private readonly targets = new Map<string, DingtalkTarget>();
  private readonly tokens: Record<"api" | "legacy", { value?: string; expiresAt?: number; pending?: Promise<string> }> = {
    api: {}, legacy: {},
  };
  private started = false;
  private closed = false;

  /** 确定机器人的会话标识，仅在启用卡片时提供选择和进度能力。 */
  constructor(
    private readonly config: Config["dingtalk"],
    private readonly request: typeof fetch = fetch,
  ) {
    if (!config.clientId || !config.clientSecret) throw new Error("缺少钉钉应用凭据");
    this.botId = config.robotCode || config.clientId;
    this.stream = new RestartableDingtalkStream({ clientId: config.clientId, clientSecret: config.clientSecret });
    if (config.cardsEnabled) {
      this.sendSelection = (source, card) => this.publishSelection(dingtalkTarget(source), card);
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

  /** 读取当前 Stream 连接状态。 */
  get isConnected(): boolean { return this.stream.connected; }

  /** 注册机器人消息和卡片回调，处理期间保存原消息的回复目标。 */
  start({ onMessage, onSelection }: ChannelHandlers): void {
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
      this.targets.set(messageId, dingtalkTarget({ chatId, chatType }));
      void onMessage(message).catch((error: unknown) => {
        console.error("钉钉消息处理失败", { messageId, error });
      }).finally(() => this.targets.delete(messageId));
    });
    if (this.config.cardsEnabled) this.stream.registerCallbackListener(TOPIC_CARD, (frame) => {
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

  /** 停止回调并释放 Stream 连接。 */
  stop(): void {
    this.closed = true;
    if (!this.started) return;
    this.stream.disconnect();
    this.targets.clear();
  }

  /** 将进度卡片更新为最终回答。 */
  async finalizeReplyCard(cardId: string, text: string): Promise<void> {
    await this.updateCard(cardId, text, "FINISH");
  }

  /** 读操作始终用发起人身份，主动发送只对交互回合开放。 */
  createTools({ source, interactive }: ChannelToolContext) {
    return createDingtalkTools(this, source, interactive);
  }

  /** 私聊使用员工 ID，群聊使用会话 ID。 */
  sendFile(source: MessageSource, kind: "file" | "image", name: string, data: Buffer) {
    return this.sendAttachment(dingtalkTarget(source), kind, name, data);
  }

  /** 用请求标识关联钉钉卡片和后续按钮事件。 */
  private async publishSelection(target: DingtalkTarget, card: SelectionCard): Promise<void> {
    await this.createCard(target, card.id, card.question, card);
  }

  /** 按会话目标创建并投递回答卡片或单选卡片。 */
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
        imGroupOpenDeliverModel: { robotCode: this.botId },
      } : {
        imRobotOpenSpaceModel: { supportForward: false },
        imRobotOpenDeliverModel: { robotCode: this.botId },
      }),
    }, "POST");
  }

  /** 沿用原卡片标识，更新正文及流转状态。 */
  private async updateCard(id: string, text: string, status: "PROCESSING" | "FINISH" | "CONFIRMED") {
    await this.cardRequest("/v1.0/card/ai/instances/update", {
      outTrackId: id,
      outUpdateId: randomUUID(),
      flowStatus: status,
      a2uiMessages: cardMessages(id, cardComponents(text), false),
    }, "PUT");
  }

  /** 同时核对请求状态和逐个目标的投递结果。 */
  private async cardRequest(path: string, data: Payload, method: "POST" | "PUT") {
    const response = await this.requestApi(path, data, method);
    const result = response.result as { deliverResults?: Array<{ success?: boolean }> } | undefined;
    if (response.success !== true || result?.deliverResults?.some((item) => item.success !== true)) {
      throw new Error("钉钉 AI 卡片未投递成功，请检查应用权限");
    }
  }

  /** 只向本次机器人事件关联的会话回复。 */
  async reply(messageId: string, message: OutboundMessage): Promise<void> {
    const target = this.targets.get(messageId);
    if (!target) throw new Error("钉钉回复目标已失效");
    await this.sendTo(target, message);
  }

  /** 校验机器人编码和目标类型，避免改配后误投。 */
  async sendScheduled(target: ScheduledDeliveryTarget, message: OutboundMessage) {
    const kind = botScopeKind(this.platform, this.botId, target.chatId, target.scope);
    if (target.channel !== this.platform || !kind) {
      throw new Error("钉钉定时任务目标与当前机器人不匹配");
    }
    return this.sendTo({ id: target.chatId, kind }, message);
  }

  /** 按字符分段发送长文本，保留全部分段回执。 */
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

  /** 通过媒体接口上传文件，再向目标会话发送资源消息。 */
  async sendAttachment(target: DingtalkTarget, kind: "file" | "image", name: string, data: Buffer) {
    const uploadUrl = new URL("/media/upload", LEGACY_API);
    uploadUrl.searchParams.set("access_token", await this.getToken("legacy"));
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

  /** 用机器人身份将下载码换成临时地址。 */
  private async resolveAttachment(key: string) {
    const resolved = await this.requestApi("/v1.0/robot/messageFiles/download", {
      robotCode: this.botId,
      downloadCode: key,
    });
    if (typeof resolved.downloadUrl !== "string") throw new Error("钉钉未返回附件下载地址");
    return resolved.downloadUrl;
  }

  /** 下载当前消息对应的机器人资源。 */
  async downloadAttachment(_messageId: string, key: string) {
    return this.fetchAttachment(await this.resolveAttachment(key));
  }

  /** 检查下载地址并限制响应大小。 */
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
    if (this.closed) throw new Error("钉钉连接已关闭");
    const response = await this.request(url, { signal: AbortSignal.timeout(20_000) }).catch(() => {
      throw new Error("钉钉附件下载失败");
    });
    if (!response.ok || !response.body) throw new Error(`钉钉附件下载失败，HTTP ${response.status}`);
    const data = await readLimitedStream(response.body, MAX_DOWNLOAD_BYTES, "钉钉附件超过 10 MB");
    const lastPath = url.pathname.split("/").at(-1);
    return { data, filename: lastPath?.includes(".") ? lastPath : undefined };
  }

  /** 同一张图片存在多个下载码时按顺序尝试。 */
  async downloadImage(_messageId: string, key: string) {
    const [primary, alternate] = pictureDownloadCodes(key);
    const downloadUrl = await this.resolveAttachment(primary!).catch((error: unknown) => {
      if (!alternate) throw error;
      return this.resolveAttachment(alternate);
    });
    const { data } = await this.fetchAttachment(downloadUrl);
    const mimeType = detectImageMimeType(data);
    if (!mimeType) throw new Error("钉钉图片格式不受支持");
    return { data, mimeType };
  }

  /** 区分员工私聊和群消息接口，要求返回投递受理凭据。 */
  private async sendRobotMessage(target: DingtalkTarget, msgKey: string, params: Payload) {
    const path = target.kind === "group" ? "groupMessages/send" : "oToMessages/batchSend";
    const result = await this.requestApi(`/v1.0/robot/${path}`, {
      robotCode: this.botId,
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

  /** 两套钉钉 API 的凭据互不混用，同一接口并发刷新只发起一次请求。 */
  private async getToken(kind: "api" | "legacy" = "api"): Promise<string> {
    const token = this.tokens[kind];
    if (token.value && token.expiresAt && Date.now() < token.expiresAt) return token.value;
    token.pending ??= this.fetchToken(kind).then(({ value, expires }) => {
      if (typeof value !== "string" || !value) throw new Error("钉钉未返回访问凭据");
      const seconds = typeof expires === "number" ? expires : 7200;
      token.expiresAt = Date.now() + Math.max(0, seconds - 60) * 1000;
      token.value = value;
      return value;
    }).finally(() => { token.pending = undefined; });
    return token.pending;
  }

  /** 将旧版通讯录和媒体接口、新版机器人接口的返回值转为同一格式。 */
  private async fetchToken(kind: "api" | "legacy") {
    if (kind === "legacy") {
      const url = new URL("/gettoken", LEGACY_API);
      url.searchParams.set("appkey", this.config.clientId!);
      url.searchParams.set("appsecret", this.config.clientSecret!);
      const result = await this.json(url);
      return { value: result.access_token, expires: result.expires_in };
    }
    const result = await this.json(new URL("/v1.0/oauth2/accessToken", API), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ appKey: this.config.clientId, appSecret: this.config.clientSecret }),
    });
    return { value: result.accessToken, expires: result.expireIn };
  }

  /** 旧版通讯录接口需要校验 HTTP 成功响应中的业务错误码。 */
  async requestDirectory(path: "/topapi/v2/department/listsub" | "/topapi/v2/department/get" | "/topapi/v2/user/list" | "/topapi/v2/user/get", data: Payload) {
    const url = new URL(path, LEGACY_API);
    url.searchParams.set("access_token", await this.getToken("legacy"));
    const response = await this.json(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
    if (response.errcode !== 0 || response.result === undefined) throw new Error(`钉钉通讯录未返回查询结果：${path}`);
    return response.result;
  }

  /** 将员工 ID 转换为文档接口需要的操作人标识。 */
  async resolveOperatorId(staffId: string): Promise<string> {
    const user = await this.requestDirectory("/topapi/v2/user/get", { userid: staffId }) as { unionid?: unknown };
    if (typeof user?.unionid !== "string" || !user.unionid) throw new Error("未能获取当前发起人的钉钉 Union ID");
    return user.unionid;
  }

  /** 给新版开放接口附加应用令牌及查询参数。 */
  async requestApi(path: string, data: Payload, method = "POST", query?: Record<string, string>): Promise<Payload> {
    const url = new URL(path, API);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    return this.json(url, {
      method,
      headers: { "content-type": "application/json", "x-acs-dingtalk-access-token": await this.getToken() },
      ...(method === "GET" ? {} : { body: JSON.stringify(data) }),
    });
  }

  /** 统一处理钉钉 HTTP 请求与 JSON 响应。 */
  private async json(url: URL, options: RequestInit = {}): Promise<Payload> {
    if (this.closed) throw new Error("钉钉连接已关闭");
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
