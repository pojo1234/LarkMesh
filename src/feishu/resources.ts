import type { FeishuGateway } from "./client.js";

export const segment = (value: string) => {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error("飞书资源 ID 格式无效");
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

export { WorkspaceFiles as FeishuFiles } from "../tools/workspace-files.js";
