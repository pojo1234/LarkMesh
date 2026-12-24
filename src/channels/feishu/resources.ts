/** 解析飞书链接与知识库节点，提供文档和表格工具共用的资源定位规则。 */
import { Type } from "typebox";
import type { FeishuGateway } from "./client.js";

const idPattern = /^[A-Za-z0-9_-]+$/;
export const resourceId = Type.String({ minLength: 1, maxLength: 200, pattern: idPattern.source });
export const resolveAction = Type.Object({ action: Type.Literal("resolve"), url: Type.String({ maxLength: 2000 }) }, { additionalProperties: false });

/** 只允许合法资源标识进入接口路径。 */
export const segment = (value: string) => {
  if (!idPattern.test(value)) throw new Error("飞书资源 ID 格式无效");
  return value;
};

/** Wiki token 必须先解析到底层对象，保留链接中的表和视图定位信息。 */
export async function resolveFeishuResource(gateway: Pick<FeishuGateway, "requestBot">, input: string) {
  const url = new URL(input);
  if (url.protocol !== "https:") throw new Error("飞书链接必须使用 HTTPS");
  const match = url.pathname.match(/^\/(docx|wiki|base|bitable|sheets|file|drive\/folder)\/([A-Za-z0-9_-]+)\/?$/);
  if (!match) throw new Error("不支持的飞书资源链接");
  let type: string = match[1]!;
  let token = match[2]!;
  let title: string | undefined;
  if (type === "wiki") {
    const result = await gateway.requestBot<{ node?: { obj_type: string; obj_token: string; title?: string } }>(
      "GET", "/open-apis/wiki/v2/spaces/get_node", { token },
    );
    if (!result.node?.obj_token) throw new Error("Wiki 未返回底层资源");
    type = result.node.obj_type;
    token = segment(result.node.obj_token);
    title = result.node.title;
  }
  if (type === "base") type = "bitable";
  if (type === "drive/folder") type = "folder";
  return { type, token, title, tableId: url.searchParams.get("table") ?? undefined, viewId: url.searchParams.get("view") ?? undefined };
}
