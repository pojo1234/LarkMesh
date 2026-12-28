/** 本机调试只接收文本历史和本轮附件，不接受客户端传入文件路径、角色或工具列表。 */
import type { ServerResponse } from "node:http";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ChatInput, ChatRunner } from "../agent/debug.js";
import { isUtf8 } from "node:buffer";

const schema = Type.Object({
  prompt: Type.String({ maxLength: 16000 }),
  history: Type.Array(Type.Object({
    question: Type.String({ maxLength: 16000 }),
    answer: Type.String({ maxLength: 64000 }),
  }, { additionalProperties: false }), { maxItems: 10 }),
  file: Type.Optional(Type.Object({
    name: Type.String({ minLength: 1, maxLength: 255 }),
    data: Type.String({ minLength: 1, maxLength: 6990508 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

export function parseChat(body: unknown): ChatInput {
  if (!Value.Check(schema, body) || (!body.prompt.trim() && !body.file)) throw new Error("请检查消息长度和对话格式");
  const result: ChatInput = { prompt: body.prompt.trim() || "请分析附件。", history: body.history };
  if (body.file) {
    const { name, data } = body.file;
    const bytes = Buffer.from(data, "base64");
    if (!bytes.length || bytes.length > 5 * 1024 * 1024 || bytes.toString("base64") !== data) throw new Error("附件无效或超过 5 MB");
    const mime = bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a" ? "image/png"
      : bytes.subarray(0, 3).toString("hex") === "ffd8ff" ? "image/jpeg"
      : bytes.subarray(0, 5).toString() === "%PDF-" ? "application/pdf" : "text/plain";
    if (mime === "text/plain" && (bytes.length > 64000 || bytes.includes(0) || !isUtf8(bytes))) {
      throw new Error("支持 PNG、JPEG、PDF 和 64 KB 以内的 UTF-8 文本");
    }
    result.file = { name, data: bytes, mime };
  }
  return result;
}

/** 调试断联时终止推理，正式会话只断开订阅。流内错误不透传上游响应或凭据。 */
export async function streamChat(response: ServerResponse, input: ChatInput, runner: ChatRunner, headers: Record<string, string>, detached = false) {
  if (response.destroyed) return;
  const controller = new AbortController();
  const stop = () => controller.abort();
  response.once("close", stop);
  const timeout = detached ? undefined : setTimeout(stop, 180000);
  response.writeHead(200, { ...headers, "content-type": "application/x-ndjson; charset=utf-8" });
  response.flushHeaders();
  try {
    await runner(input, controller.signal, event => {
      if (!controller.signal.aborted) response.write(JSON.stringify(event) + "\n");
    });
  } catch {
    if (!response.destroyed) response.write(JSON.stringify({ type: "error", text: controller.signal.aborted
      ? "本轮已超时，请缩短问题后重试。" : "请求失败，请检查模型连接、Skill 或附件支持情况。" }) + "\n");
  } finally {
    clearTimeout(timeout);
    response.off("close", stop);
    response.end();
  }
}
