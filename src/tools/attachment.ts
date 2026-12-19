import { basename, join } from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { IncomingFile } from "../agent/runtime.js";
import { Type } from "typebox";
import { defineTool } from "./types.js";
import { toolResult } from "./result.js";

/** 保留已下载的附件，每批独立存放，避免同名文件相互覆盖。 */
export async function saveAttachments(root: string, files: IncomingFile[]): Promise<string[]> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  const dir = await mkdtemp(join(root, "batch-"));
  try {
    const paths: string[] = [];
    for (const file of files) {
      const name = Array.from(basename(file.name.replaceAll("\\", "/")).replace(/[^\p{L}\p{N}._-]/gu, "_"))
        .slice(-60).join("") || "attachment";
      const path = join(dir, `${paths.length + 1}-${name}`);
      await writeFile(path, file.data, { flag: "wx", mode: 0o600 });
      paths.push(path);
    }
    return paths;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function transcribeAttachment(filename: string, data: Buffer, settings?: { url?: string; model: string; apiKey?: string }): Promise<string> {
  const url = settings ? settings.url : process.env.LARKMESH_TRANSCRIPTION_URL?.trim();
  if (!url) throw new Error("语音转写未配置 LARKMESH_TRANSCRIPTION_URL");
  if (data.length > 10 * 1024 * 1024) throw new Error("语音不能超过 10 MB");
  const form = new FormData();
  form.set("file", new Blob([Uint8Array.from(data)]), basename(filename));
  form.set("model", settings?.model ?? (process.env.LARKMESH_TRANSCRIPTION_MODEL?.trim() || "whisper-1"));
  const key = settings ? settings.apiKey : process.env.LARKMESH_TRANSCRIPTION_API_KEY?.trim();
  const response = await fetch(url, {
    method: "POST",
    body: form,
    headers: key ? { Authorization: `Bearer ${key}` } : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`语音转写失败，HTTP ${response.status}`);
  const payload = await response.json() as { text?: unknown };
  if (typeof payload.text !== "string" || !payload.text.trim()) throw new Error("语音没有可用的转写结果");
  return payload.text.trim();
}

export function createSendAttachmentTool(
  files: { read(path: string, maxBytes?: number): Promise<Buffer> },
  send: (kind: "file" | "image", name: string, data: Buffer) => Promise<unknown>,
) {
  return defineTool({
    name: "send_attachment",
    label: "发送会话附件",
    description: "把工作区生成的文件或图片发送到当前请求所在会话。",
    parameters: Type.Object({
      path: Type.String({ minLength: 1, maxLength: 1000 }),
      kind: Type.Union([Type.Literal("file"), Type.Literal("image")]),
    }),
    async execute(_id, { path, kind }) {
      const data = await files.read(path, 10 * 1024 * 1024);
      return toolResult(await send(kind, basename(path), data));
    },
  });
}
