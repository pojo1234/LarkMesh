import { open } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { Queryable } from "../../../database/src/types.js";
import { scopeKind, channelNames } from "../channels/channel.js";
import { ConfigError } from "../config.js";
import { noLink } from "../workspace.js";
import { stableId } from "../storage.js";
import type { WebChat } from "./web-chat.js";

interface Binding {
  scope: string;
  session_id: string;
  session_file: string;
  updated_at: Date;
}
type Exchange = {
  role: "用户" | "助手" | "定时任务";
  text: string;
  tokens?: number;
  time?: string | number;
  model?: string;
  tools?: string[];
};
type Summary = {
  id: string;
  channel: keyof typeof channelNames;
  scope: string;
  title: string;
  updated: number;
  tokens: number;
  messages: number;
  tools: number;
  running: boolean;
  preview: string;
  unavailable?: boolean;
  truncated?: boolean;
};
const mask = (text: string) =>
  text.replace(
    /(?:bearer\s+|(?:password|token|secret|api[_-]?key|密码|密钥)["']?\s*[=:：]\s*)(?:"[^"]*"|'[^']*'|[^\s,，]+)/gi,
    "[已隐藏]",
  );
const label = { dm: "私聊", group: "群聊", topic: "话题" };
const source = (scope: string) =>
  scope.startsWith("wecom:") ? "wecom" : scope.startsWith("dingtalk:") ? "dingtalk" : "feishu";

interface NativeEntry {
  type: string;
  id?: string;
  timestamp?: string;
  customType?: string;
  content?: string;
  message?: {
    role: string;
    content: string | { type: string; text?: string; name?: string }[];
    model?: string;
    usage?: { totalTokens?: number };
  };
}
/** 只导出展示用文本与工具名，过滤系统提示、引用上下文、附件、工具参数、内部推理和工具原始返回。 */
function visibleEntry(line: string): Exchange | undefined {
  const record = JSON.parse(line) as NativeEntry;
  const { type, message: m } = record;
  const timestamp = typeof record.timestamp === "string" ? record.timestamp : undefined;
  if (type === "custom_message" && record.customType === "scheduled_result" && typeof record.content === "string") {
    const text = record.content.match(/^<scheduled_result [^>]*>\n([\s\S]*)\n<\/scheduled_result>$/)?.[1];
    if (text) return { role: "定时任务", text: mask(text), time: timestamp };
  }
  if (type !== "message" || !m || (m.role !== "user" && m.role !== "assistant")) return;
  const blocks = Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }];
  let text = blocks
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
  if (m.role === "user") {
    const marker = "\n\n用户消息：";
    if (text.startsWith("<skill ")) text = text.includes("</skill>") ? text.split("</skill>").at(-1)!.trim() : "";
    else if (!text.startsWith("/skill:") && text.includes(marker))
      text = text.slice(text.lastIndexOf(marker) + marker.length);
    else if (text.startsWith("用户消息：")) text = text.slice("用户消息：".length);
    text = text.split(/\n聊天附件（|<shared_memory>|<chat_attachments |<quoted_/)[0]!.trim();
    return { role: "用户", text: mask(text || "附件或指令"), time: timestamp };
  }
  const tools = blocks
    .filter((b) => b.type === "toolCall")
    .map((b) => (typeof b.name === "string" ? mask(b.name) : "工具"));
  return {
    role: "助手",
    text: mask(text),
    time: timestamp,
    model: typeof m.model === "string" ? mask(m.model) : undefined,
    tokens: Number.isFinite(m.usage?.totalTokens) ? m.usage?.totalTokens : 0,
    tools,
  };
}

/** 只读当前 Pi 绑定。客户端只传会话标识，不接受日志路径。 */
export class SessionCenter {
  // 缓存只保留展示内容。限制总字节数，源文件有变化即重新解析。
  private cache = new Map<string, { key: string; size: number; items: Exchange[]; truncated: boolean }>();
  private cachedBytes = 0;
  constructor(
    private db: Queryable,
    private sessions: string,
    private chat: WebChat,
  ) {}

  private async history(binding: Binding) {
    const root = resolve(this.sessions);
    const dir = join(root, stableId(binding.scope));
    const path = resolve(binding.session_file);
    if (
      !path.endsWith(".jsonl") ||
      path !== join(dir, basename(path)) ||
      !(await noLink(root))?.isDirectory() ||
      !(await noLink(dir))?.isDirectory() ||
      !(await noLink(path))?.isFile()
    )
      throw new ConfigError("当前本机缺少该会话的历史文件");
    const file = await open(path, "r");
    const items: Exchange[] = [];
    let truncated = false;
    try {
      const stat = await file.stat();
      const key = [binding.session_id, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
      const hit = this.cache.get(path);
      if (hit?.key === key) return { items: hit.items, truncated: hit.truncated };
      const records = file.readLines();
      let header = false;
      for await (const line of records) {
        if (!line.trim()) continue;
        if (!header) {
          const first = JSON.parse(line);
          if (first.type !== "session" || first.id !== binding.session_id) throw new ConfigError("会话标识不匹配");
          header = true;
          continue;
        }
        try {
          const entry = visibleEntry(line);
          if (entry) items.push(entry);
        } catch {
          truncated = true;
        }
      }
      if (!header || !stat.size) throw new ConfigError("会话记录为空");
      if (stat.size <= 8_000_000) {
        const previous = this.cache.get(path);
        if (previous) this.cachedBytes -= previous.size;
        this.cache.set(path, { key, size: stat.size, items, truncated });
        this.cachedBytes += stat.size;
        while (this.cachedBytes > 24_000_000 || this.cache.size > 200) {
          const first = this.cache.keys().next().value!;
          this.cachedBytes -= this.cache.get(first)!.size;
          this.cache.delete(first);
        }
      }
      return { items, truncated };
    } finally {
      await file.close();
    }
  }

  async request(b: Record<string, unknown>) {
    const detail = typeof b.id === "string" ? b.id : "";
    const channel = typeof b.channel === "string" ? b.channel : "";
    const query = typeof b.query === "string" ? b.query.trim().slice(0, 128).toLowerCase() : "";
    const offset = Number.isSafeInteger(b.offset) ? Math.max(Number(b.offset), 0) : 0;
    const results: Summary[] = [];
    const add = (info: Omit<Summary, "tokens" | "messages" | "tools" | "preview">, items: Exchange[]) => {
      const match = query
        ? items.find(
            (m) => m.text.toLowerCase().includes(query) || m.tools?.some((t) => t.toLowerCase().includes(query)),
          )
        : undefined;
      if (query && !match && !(info.scope + " " + info.title).toLowerCase().includes(query)) return;
      const text = match?.text || items.at(-1)?.text || "";
      const start = query ? Math.max(0, text.toLowerCase().indexOf(query) - 25) : 0;
      const summary: Summary = {
        ...info,
        preview: text.slice(start, start + 116),
        messages: items.length,
        tools: items.reduce((n, m) => n + (m.tools?.length || 0), 0),
        tokens: items.reduce((n, m) => n + (m.tokens || 0), 0),
      };
      results.push(summary);
      if (detail) {
        const end = Math.max(0, items.length - offset);
        return { summary, items: items.slice(Math.max(0, end - 60), end), more: end > 60, total: items.length };
      }
    };
    if (!channel || channel === "web")
      for (const thread of this.chat.list()) {
        if (detail && detail !== thread.id) continue;
        const items = thread.turns.flatMap((t): Exchange[] => [
          { role: t.question === "定时任务" ? "定时任务" : "用户", text: mask(t.question), time: t.startedAt },
          {
            role: "助手",
            text: mask(t.answer || t.error || t.state),
            tools: t.tools.map((tool) => tool.name),
            tokens: t.tokens,
            time: t.startedAt ? t.startedAt + t.ms : undefined,
          },
        ]);
        const hit = add(
          {
            id: thread.id,
            channel: "web",
            scope: "web:" + thread.id,
            title: mask(thread.title || thread.turns[0]?.question.slice(0, 64) || "新对话"),
            updated: thread.updated,
            running: this.chat.isRunning(thread.id),
          },
          items,
        );
        if (hit) return hit;
      }
    if (channel !== "web") {
      const { rows } = await this.db.query<Binding>(
        "SELECT scope,session_id,session_file,updated_at FROM larkmesh.conversation_binding WHERE session_file IS NOT NULL AND scope NOT LIKE 'web:%' ORDER BY updated_at DESC",
      );
      for (const binding of rows) {
        const scope = binding.scope,
          id = stableId(scope),
          platform = source(scope);
        if ((channel && channel !== platform) || (detail && detail !== id)) continue;
        let items: Exchange[] = [],
          unavailable = false,
          truncated = false;
        try {
          ({ items, truncated } = await this.history(binding));
        } catch {
          unavailable = true;
        }
        const title =
          items.find((m) => m.role === "用户")?.text.slice(0, 64) || channelNames[platform] + label[scopeKind(scope)];
        const hit = add(
          {
            id,
            channel: platform,
            scope,
            title,
            updated: new Date(binding.updated_at).getTime(),
            running: false,
            unavailable,
            truncated,
          },
          items,
        );
        if (hit) return hit;
      }
    }
    if (detail) throw new ConfigError("会话已移除或不可用");
    results.sort((a, b) => b.updated - a.updated);
    return { items: results.slice(offset, offset + 40), total: results.length };
  }
}
