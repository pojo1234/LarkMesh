/** 仅加载使用的钉钉 SDK 模块，避免根入口初始化所有业务客户端。 */
import card from "@alicloud/dingtalk/dist/card_1_0/client.js";
import doc from "@alicloud/dingtalk/dist/doc_1_0/client.js";
import notable from "@alicloud/dingtalk/dist/notable_1_0/client.js";
import oauth from "@alicloud/dingtalk/dist/oauth2_1_0/client.js";
import robot from "@alicloud/dingtalk/dist/robot_1_0/client.js";
import { Config } from "@alicloud/openapi-client";
import { RuntimeOptions } from "@alicloud/tea-util";
import type { DingtalkTarget } from "./events.js";

// 部分生成方法默认 HTTP。显式指定 HTTPS，投递超时后不由 SDK 自动重发。
const config = new Config({ protocol: "https", regionId: "central" });
const runtime = new RuntimeOptions({ connectTimeout: 20_000, readTimeout: 20_000, autoretry: false, maxAttempts: 1 });

/** SDK 异常可能携带请求头、凭据及原始业务数据，只保留可公开的诊断字段。 */
function sdkError(action: string, error: unknown) {
  const { code, statusCode, data } = (error ?? {}) as { code?: unknown; statusCode?: unknown; data?: Record<string, unknown> };
  const safe = (value: unknown) => typeof value === "string" && /^[\w.-]{1,128}$/.test(value) ? value : "";
  const id = safe(data?.requestId ?? data?.requestid ?? data?.RequestId);
  const trace = id ? `，请求 ID ${id}` : "";
  if (action === "DocBlocksQuery" && statusCode === 403 && code === "Forbidden.AccessDenied.AccessTokenPermissionDenied") {
    return new Error(`钉钉应用未获授权读取文档正文块（HTTP 403，${code}${trace}）。请管理员检查文档读取权限「企业存储文件读权限」Storage.File.Read，授权前请勿重试。`);
  }
  const status = typeof statusCode === "number" ? `，HTTP ${statusCode}` : "";
  return new Error(`钉钉接口失败：${action}${status}，错误码 ${safe(code) || "unknown"}${trace}`);
}

async function body<T>(action: string, send: () => Promise<{ body?: T }>) {
  const result = await send().catch((error: unknown) => { throw sdkError(action, error); });
  if (!result.body) throw new Error(`钉钉接口未返回结果：${action}`);
  return result.body;
}

/** SDK 直接拼接路径，外部传入的单段 ID、表名及区域只在此编码一次。 */
function segment(value: string): string {
  if (!value.trim() || value === "." || value === ".." || /[/\\\u0000-\u001f]/.test(value)) {
    throw new Error("钉钉资源路径参数无效");
  }
  return encodeURIComponent(value);
}

export class DingtalkOpenApi {
  private readonly oauth = new oauth.default(config);
  private readonly robot = new robot.default(config);
  private readonly card = new card.default(config);
  private readonly doc = new doc.default(config);
  private readonly notable = new notable.default(config);

  private closed = false;
  private cached?: { token: string; expiresAt: number };
  private pending?: Promise<string>;

  constructor(private readonly appKey: string, private readonly appSecret: string) {}

  close() {
    this.closed = true;
    this.cached = undefined;
  }

  /** 新版和旧版接口使用同一企业内部应用凭据，合并并发刷新，提前一分钟失效。 */
  async accessToken(): Promise<string> {
    if (this.closed) throw new Error("钉钉连接已关闭");
    if (this.cached && Date.now() < this.cached.expiresAt) return this.cached.token;
    this.pending ??= body("GetAccessToken", () => this.oauth.getAccessTokenWithOptions(
      new oauth.GetAccessTokenRequest({ appKey: this.appKey, appSecret: this.appSecret }), {}, runtime)
    ).then(({ accessToken, expireIn }) => {
      if (this.closed) throw new Error("钉钉连接已关闭");
      if (!accessToken) throw new Error("钉钉未返回访问凭据");
      this.cached = { token: accessToken, expiresAt: Date.now() + Math.max(0, (expireIn ?? 7200) - 60) * 1000 };
      return accessToken;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async call<T>(action: string, send: (headers: { xAcsDingtalkAccessToken: string }) => Promise<{ body?: T }>) {
    const xAcsDingtalkAccessToken = await this.accessToken();
    if (this.closed) throw new Error("钉钉连接已关闭");
    return body(action, () => send({ xAcsDingtalkAccessToken }));
  }

  send(target: DingtalkTarget, robotCode: string, msgKey: string, msgParam: string) {
    const message = { robotCode, msgKey, msgParam };
    return target.kind === "group"
      ? this.call("OrgGroupSend", h => this.robot.orgGroupSendWithOptions(
        new robot.OrgGroupSendRequest({ ...message, openConversationId: target.id }), new robot.OrgGroupSendHeaders(h), runtime))
      : this.call("BatchSendOTO", h => this.robot.batchSendOTOWithOptions(
        new robot.BatchSendOTORequest({ ...message, userIds: [target.id] }), new robot.BatchSendOTOHeaders(h), runtime));
  }

  download(robotCode: string, downloadCode: string) {
    return this.call("RobotMessageFileDownload", h => this.robot.robotMessageFileDownloadWithOptions(
      new robot.RobotMessageFileDownloadRequest({ robotCode, downloadCode }), new robot.RobotMessageFileDownloadHeaders(h), runtime));
  }

  createCard(data: Record<string, unknown>) {
    return this.call("CreateAndDeliverAICard", h => this.card.createAndDeliverAICardWithOptions(
      new card.CreateAndDeliverAICardRequest(data), new card.CreateAndDeliverAICardHeaders(h), runtime));
  }

  updateCard(data: Record<string, unknown>) {
    return this.call("UpdateAICard", h => this.card.updateAICardWithOptions(
      new card.UpdateAICardRequest(data), new card.UpdateAICardHeaders(h), runtime));
  }

  blocks(operatorId: string, docKey: string, startIndex?: number, endIndex?: number) {
    return this.call("DocBlocksQuery", h => this.doc.docBlocksQueryWithOptions(segment(docKey),
      new doc.DocBlocksQueryRequest({ operatorId, startIndex, endIndex }), new doc.DocBlocksQueryHeaders(h), runtime));
  }

  sheets(operatorId: string, workbookId: string) {
    return this.call("GetAllSheets", h => this.doc.getAllSheetsWithOptions(segment(workbookId),
      new doc.GetAllSheetsRequest({ operatorId }), new doc.GetAllSheetsHeaders(h), runtime));
  }

  range(operatorId: string, workbookId: string, sheetId: string, range: string) {
    return this.call("GetRange", h => this.doc.getRangeWithOptions(segment(workbookId), segment(sheetId), segment(range),
      new doc.GetRangeRequest({ operatorId }), new doc.GetRangeHeaders(h), runtime));
  }

  tables(operatorId: string, baseId: string) {
    return this.call("Notable.GetAllSheets", h => this.notable.getAllSheetsWithOptions(segment(baseId),
      new notable.GetAllSheetsRequest({ operatorId }), new notable.GetAllSheetsHeaders(h), runtime));
  }

  fields(operatorId: string, baseId: string, sheet: string) {
    return this.call("GetAllFields", h => this.notable.getAllFieldsWithOptions(segment(baseId), segment(sheet),
      new notable.GetAllFieldsRequest({ operatorId }), new notable.GetAllFieldsHeaders(h), runtime));
  }

  record(operatorId: string, baseId: string, sheet: string, recordId: string) {
    return this.call("GetRecord", h => this.notable.getRecordWithOptions(segment(baseId), segment(sheet), segment(recordId),
      new notable.GetRecordRequest({ operatorId }), new notable.GetRecordHeaders(h), runtime));
  }

  records(operatorId: string, baseId: string, sheet: string, maxResults: number, fieldIdOrNames?: string[], nextToken?: string) {
    return this.call("ListRecords", h => this.notable.listRecordsWithOptions(segment(baseId), segment(sheet),
      new notable.ListRecordsRequest({ operatorId, maxResults, fieldIdOrNames, nextToken }), new notable.ListRecordsHeaders(h), runtime));
  }
}
