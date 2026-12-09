import { open, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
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

/** 文件 Tool 仅接受 Workspace 内的相对路径，并校验符号链接的真实目标。 */
export class FeishuFiles {
  constructor(private readonly root: string) {}

  private async path(input: string, writing = false) {
    if (!input || isAbsolute(input)) throw new Error("文件路径必须是 Workspace 内的相对路径");
    const root = await realpath(this.root);
    const target = resolve(root, input);
    const actual = writing ? resolve(await realpath(dirname(target)), basename(target)) : await realpath(target);
    const rel = relative(root, actual);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("文件路径超出 Workspace");
    return actual;
  }

  async read(input: string, maxBytes = 20 * 1024 * 1024) {
    const handle = await open(await this.path(input), "r");
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size === 0 || info.size > maxBytes) throw new Error(`必须是 1 到 ${maxBytes} 字节的普通文件`);
      return await handle.readFile();
    } finally { await handle.close(); }
  }

  async write(input: string, data: Buffer) {
    const target = await this.path(input, true);
    const handle = await open(target, "wx", 0o600);
    try { await handle.writeFile(data); } finally { await handle.close(); }
    return { path: target, bytes: data.length };
  }
}
