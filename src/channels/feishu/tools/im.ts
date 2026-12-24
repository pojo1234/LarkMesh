/** 对模型开放飞书通讯录查询、消息和附件操作，按回合限制主动发送。 */
import { defineTool, toolResult } from "../../../tools/tool.js";
import { resourceId as id } from "../resources.js";
import { Type } from "typebox";
import { createHash } from "node:crypto";
import { basename } from "node:path";
import type { FeishuGateway } from "../client.js";
import type { WorkspaceFiles } from "../../../tools/workspace-files.js";

const target = {
  receiveIdType: Type.Union([Type.Literal("open_id"), Type.Literal("chat_id")]),
  receiveId: id,
};

const readActions = [
  Type.Object({
    action: Type.Literal("search_user"),
    query: Type.String({ minLength: 1, maxLength: 100 }),
  }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("search_chats"), query: Type.String({ minLength: 1, maxLength: 100 }), pageToken: Type.Optional(id) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("resolve_user_email"), email: Type.String({ minLength: 3, maxLength: 254, pattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$" }) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("download_attachment"), messageId: id, fileKey: id, kind: Type.Union([Type.Literal("image"), Type.Literal("file")]), path: Type.String({ minLength: 1, maxLength: 1000 }) }, { additionalProperties: false }),
] as const;
const feishuImSchema = Type.Union([
  ...readActions,
  Type.Object({
    action: Type.Literal("send_message"),
    receiveIdType: Type.Union([Type.Literal("open_id"), Type.Literal("chat_id")]),
    receiveId: Type.String({ minLength: 3, maxLength: 200 }),
    text: Type.String({ minLength: 1, maxLength: 30_000 }),
  }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("reply_message"), messageId: id, text: Type.String({ minLength: 1, maxLength: 6000 }), inThread: Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
  Type.Object({ action: Type.Literal("send_file"), ...target, path: Type.String({ minLength: 1, maxLength: 1000 }), kind: Type.Union([Type.Literal("image"), Type.Literal("file")]) }, { additionalProperties: false }),
]);

export type FeishuToolGateway = Pick<FeishuGateway, "searchUsers" | "sendTo" | "requestBot" | "uploadBotFile" | "downloadBotFile">;

/** 飞书 IM 工具入口；所有操作固定使用注入的机器人凭据。 */
export function feishuImTool(feishu: FeishuToolGateway, files: WorkspaceFiles, interactive = true) {
  const tool = defineTool<typeof feishuImSchema, unknown>({
    name: "feishu_im",
    label: "飞书机器人通讯",
    description: "使用当前机器人查人、搜索可见群、发送卡片、回复消息、发送图片/文件、下载消息附件。search_user 遍历授权部门、子部门及独立用户，通讯录内存缓存5分钟；complete=false 表示范围未完整覆盖，不能声称用户不存在或唯一匹配；totalMatches>1 时先消歧，truncated=true 表示仅展示部分候选。也可 resolve_user_email 按邮箱定位。不得猜测接收人ID，open_id 必须来自当前机器人查询或事件，不能复用其他应用个人CLI的 open_id。仅在用户明确要求时发送，成功返回 message_id 后才能声称已发送。附件 path 是 Workspace 内相对路径，下载不覆盖现有文件。",
    parameters: feishuImSchema,
    /** 先处理只读操作，在发送前再次校验权限以防绕过参数约束。 */
    execute: async (toolCallId, params) => {
      if (params.action === "search_user") {
        const result = await feishu.searchUsers(params.query);
        return {
          content: [{
            type: "text" as const,
            text: [
              result.complete ? "已完整查询当前应用授权的通讯录范围。" : "通讯录查询未完整覆盖授权范围，不能据此断言用户不存在或只有一个候选。",
              `扫描 ${result.scannedUsers} 人，匹配 ${result.totalMatches} 人${result.truncated ? "（仅展示部分候选，请提供更完整姓名或邮箱）" : ""}。`,
              JSON.stringify(result.users),
              ...result.warnings,
              "查询无结果不等于机器人无法向此人发送消息；可按邮箱进一步定位，不得改用个人身份。",
            ].join("\n"),
          }],
          details: result,
        };
      }

      if (params.action === "resolve_user_email") {
        return toolResult(await feishu.requestBot("POST", "/open-apis/contact/v3/users/batch_get_id", { user_id_type: "open_id" }, { emails: [params.email], include_resigned: false }));
      }
      if (params.action === "search_chats") {
        return toolResult(await feishu.requestBot("GET", "/open-apis/im/v1/chats/search", { query: params.query, page_size: 20, page_token: params.pageToken }));
      }
      if (params.action === "download_attachment") {
        return toolResult(await files.write(params.path, await feishu.downloadBotFile(params.fileKey, params.messageId, params.kind)));
      }
      if (!interactive) throw new Error("定时回合禁止主动发送消息");
      // 同一工具调用重试复用幂等标识，避免网络重试产生重复消息。
      const uuid = createHash("sha256").update(toolCallId).digest("hex").slice(0, 32);
      if (params.action === "reply_message") {
        return toolResult(await feishu.requestBot("POST", `/open-apis/im/v1/messages/${params.messageId}/reply`, undefined, {
          msg_type: "text", content: JSON.stringify({ text: params.text }), reply_in_thread: params.inThread ?? false, uuid,
        }));
      }
      if (params.action === "send_file") {
        const upload = await feishu.uploadBotFile(params.kind, basename(params.path), await files.read(params.path, params.kind === "image" ? 10 * 1024 * 1024 : undefined));
        return toolResult(await feishu.requestBot("POST", "/open-apis/im/v1/messages", { receive_id_type: params.receiveIdType }, {
          receive_id: params.receiveId, msg_type: params.kind, content: JSON.stringify(upload), uuid,
        }));
      }

      const sent = await feishu.sendTo(params.receiveIdType, params.receiveId, {
        kind: "answer",
        text: params.text,
      }, uuid);
      return {
        content: [{
          type: "text" as const,
          text: `机器人已真实发送飞书消息。message_id: ${sent.messageId}`,
        }],
        details: { messageId: sent.messageId, messageIds: sent.messageIds },
      };
    },
  });
  if (interactive) return tool;
  return { ...tool, parameters: Type.Union([...readActions]), description: "查询飞书用户和群聊、下载授权附件。定时结果由系统投递。" };
}
