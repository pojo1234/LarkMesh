import { execFile } from "node:child_process";
import { basename, extname } from "node:path";
import { Type } from "typebox";
import { defineTool } from "./types.js";
import { toolResult } from "./result.js";

const textExtensions = new Set([".txt", ".log", ".csv", ".tsv", ".md", ".json"]);

export function extractAttachmentText(filename: string, data: Buffer): string {
  if (!textExtensions.has(extname(filename).toLowerCase())) {
    throw new Error("聊天附件暂支持 TXT、日志、CSV、TSV、Markdown 和 JSON");
  }
  if (data.length > 128 * 1024) throw new Error("文本附件不能超过 128 KB");
  const content = new TextDecoder("utf-8", { fatal: true }).decode(data);
  if (!content.trim() || content.includes("\0")) throw new Error("附件没有可读取的文本");
  return content;
}

export async function readAttachmentText(filename: string, data: Buffer): Promise<string> {
  if (extname(filename).toLowerCase() !== ".pdf") return extractAttachmentText(filename, data);
  if (data.length > 10 * 1024 * 1024) throw new Error("PDF 不能超过 10 MB");
  const executable = process.env.LARKMESH_PDFTOTEXT?.trim() || "pdftotext";
  const text = await new Promise<string>((resolve, reject) => {
    const child = execFile(executable, ["-enc", "UTF-8", "-", "-"], {
      timeout: 15_000,
      maxBuffer: 128 * 1024,
    }, (error, stdout) => {
      if (error) {
        reject(new Error(error.code === "ENOENT"
          ? "PDF 解析需要安装 Poppler 的 pdftotext"
          : "PDF 提取失败、超时或文本超过 128 KB"));
      } else {
        resolve(stdout);
      }
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(data);
  });
  if (!text.trim()) throw new Error("PDF 没有可提取的文本，暂不支持扫描件 OCR");
  return text;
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
