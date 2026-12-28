/** 接收侧附件的本地存放与语音转写，普通文件只保存原始内容。 */
import { basename, join } from "node:path";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { detectImageMimeType } from "../channels/channel.js";
import type { IncomingFile } from "../agent/runtime.js";
import type { Config } from "../config.js";

/** 提供原图像素尺寸，避免模型根据缩放后的预览猜测。只解析文件头。 */
export function attachmentInfo(path: string, file: IncomingFile) {
  const info = { path, quoted: file.quoted === true };
  const mime = detectImageMimeType(file.data);
  if (!mime) return info;
  const dimensions = getImageDimensions(file.data.subarray(0, 128 * 1024).toString("base64"), mime);
  return dimensions?.widthPx && dimensions.heightPx ? { ...info, ...dimensions } : info;
}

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

/** 仅向已配置的转写接口提交语音。 */
export async function transcribeAttachment(filename: string, data: Buffer, settings?: Config["transcription"]): Promise<string> {
  const url = settings?.url;
  if (!url) throw new Error("请在管理后台配置语音转写地址");
  if (data.length > 10 * 1024 * 1024) throw new Error("语音不能超过 10 MB");
  const form = new FormData();
  form.set("file", new Blob([Uint8Array.from(data)]), basename(filename));
  form.set("model", settings.model);
  const response = await fetch(url, {
    method: "POST",
    body: form,
    headers: settings.apiKey ? { Authorization: `Bearer ${settings.apiKey}` } : undefined,
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`语音转写失败，HTTP ${response.status}`);
  const payload = await response.json() as { text?: unknown };
  if (typeof payload.text !== "string" || !payload.text.trim()) throw new Error("语音没有可用的转写结果");
  return payload.text.trim();
}
