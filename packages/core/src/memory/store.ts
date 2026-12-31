/** 管理共享 Markdown 记忆的写入、查重、晋升和检索。 */
import { noLink } from "../workspace.js";
import { scopeKind, type MessageSource } from "../channels/channel.js";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { atomicWrite, readText, WriteQueue } from "../storage.js";

type MemoryKind = "daily" | "durable";

export type Visibility = "shared" | "user" | "conversation";
type Reader = Pick<MessageSource, "platform" | "scope" | "senderOpenId">;
function visible(doc: MemoryDocument, reader?: Reader) {
  if (!doc.visibility || doc.visibility === "shared") return true;
  const owner = doc.sources[0];
  return reader && owner && owner.platform === reader.platform &&
    (doc.visibility === "conversation" ? reader.scope === owner.scope :
      Boolean(reader.senderOpenId && reader.senderOpenId === owner.senderOpenId));
}
interface MemoryDocument {
  pinned?: boolean;
  visibility?: Visibility;
  id: string;
  title: string;
  kind: MemoryKind;
  status: "active" | "superseded";
  createdAt: string;
  updatedAt: string;
  sources: MessageSource[];
  body: string;
}

/** 提示词与搜索工具共享来源摘要，不暴露具体群和用户标识。 */
export function formatMemory(document: MemoryDocument): string {
  const latest = document.sources.at(-1);
  const sourceType = latest ? scopeKind(latest.scope) : "unknown";
  return `[${document.id}] ${document.body}\n类型: ${document.kind}; 记录时间: ${document.updatedAt}; 来源: ${sourceType}`;
}

interface RememberInput {
  visibility?: Visibility;
  title?: string;
  body: string;
  kind: MemoryKind;
  source: MessageSource;
}

interface RememberResult {
  created: boolean;
  document: MemoryDocument;
}

interface StoredMemory {
  document: MemoryDocument;
  path: string;
  start?: number;
  end?: number;
}

// 同一个文件可以混排两种版本的块。只有被明确修改的块才换成新标记。
const ENTRY_PATTERN = /<!-- (dofinch|larkmesh)-memory\n([\s\S]*?)\n-->\n## [^\n]*\n\n([\s\S]*?)\n<!-- \/\1-memory -->/g;
const RESERVED_MARKER = /<!-- \/?(?:dofinch|larkmesh)-memory/;

/** 将英文标识与中文双字片段切分为检索词集合。 */
const grams = (text: string): Set<string> => {
  const normalized = normalizedBody(text);
  const tokens = normalized.match(/[a-z0-9_-]{2,}|[\u3400-\u9fff]{2}/g) ?? [];
  return new Set(tokens);
};

/** 统一大小写和连续空白，用于正文去重。 */
const normalizedBody = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();
const SENSITIVE_VALUE = /(?:api[_ -]?key|access[_ -]?token|password|secret|密码|验证码)\s*[:=：]\s*["']?[a-z0-9_./+\-=]{4,}/i;

/** 按上海时区确定每日记忆的文件日期。 */
const dayInShanghai = (value?: string): string => {
  const timestamp = value && /^\d+$/.test(value) ? Number(value) : Date.parse(value ?? "");
  const date = Number.isFinite(timestamp) ? new Date(timestamp) : new Date();
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
};

/** 将来源元数据和正文序列化为可独立替换的 Markdown 片段。 */
const block = (document: MemoryDocument): string => {
  const { body: _body, ...metadata } = document;
  return [
    "<!-- dofinch-memory",
    JSON.stringify(metadata, null, 2),
    "-->",
    `## ${document.title}`,
    "",
    document.body,
    "<!-- /dofinch-memory -->",
  ].join("\n");
};

/** 以 Markdown 为存储介质管理共享业务记忆，同时保留机器可解析的来源元数据。 */
export class MemoryStore {
  /** 区分每日记忆目录和可单独指定的长期记忆文件。 */
  constructor(
    private readonly dailyDir: string,
    private readonly durablePath: string,
    private readonly readOnly = false,
    private readonly personal?: MemoryStore,
  ) {}

  private readonly writes = new WriteQueue();

  /** 每日记忆可能晋升为长期记忆，两者的查重和写入必须一起排队。 */
  remember(input: RememberInput): Promise<RememberResult> {
    if (this.readOnly) return Promise.reject(new Error("工作区为只读，不能写入共享记忆"));
    if (input.visibility === "user" && !input.source.senderOpenId) throw new Error("缺少用户标识");
    if (this.personal && input.visibility && input.visibility !== "shared") return this.personal.remember(input);
    return this.writes.run(this.durablePath, () => this.save(input));
  }

  /** 校验并写入记忆；相同正文合并来源，daily 可晋升为 durable。 */
  private async save(input: RememberInput): Promise<RememberResult> {
    const body = input.body.trim();
    if (!body) throw new Error("记忆内容不能为空");
    if (body.length > 8_000) throw new Error("单条记忆不能超过 8000 字符");
    if (RESERVED_MARKER.test(body) || RESERVED_MARKER.test(input.title ?? "")) {
      throw new Error("记忆内容包含保留标记");
    }
    if (SENSITIVE_VALUE.test(body)) throw new Error("记忆内容疑似包含凭据或验证码");

    const normalized = normalizedBody(body);
    const existing = (await this.readActive()).find(
      ({ document }) => visible(document, input.source) && (document.visibility ?? "shared") === (input.visibility ?? "shared") && normalizedBody(document.body) === normalized,
    );
    if (existing) {
      if (!existing.document.sources.some((source) =>
        source.platform === input.source.platform && source.scope === input.source.scope && source.messageId === input.source.messageId)) {
        existing.document.sources.push(input.source);
      }
      existing.document.updatedAt = new Date().toISOString();
      if (input.kind === "durable" && existing.document.kind === "daily") {
        existing.document.kind = "durable";
        await this.updateBlock(existing);
        await this.append(existing.document, input.source.occurredAt);
      } else {
        await this.updateBlock(existing, block(existing.document));
      }
      return { created: false, document: existing.document };
    }

    const now = new Date().toISOString();
    const document: MemoryDocument = {
      id: randomUUID(),
      title: (input.title?.trim() || body.split("\n", 1)[0]!).replace(/\s+/g, " ").slice(0, 80),
      kind: input.kind, visibility: input.visibility,
      status: "active",
      createdAt: now,
      updatedAt: now,
      sources: [input.source],
      body,
    };
    await this.append(document, input.source.occurredAt);
    return { created: true, document };
  }

  /** 使用轻量关键词命中和更新时间排序检索记忆，避免 MVP 阶段引入向量数据库。 */
  async list(): Promise<MemoryDocument[]> {
    const items = (await this.readActive()).map(item => item.document);
    return items.concat(await this.personal?.list() ?? []);
  }

  async change(id: string, action: "edit" | "pin" | "delete", body: string): Promise<void> {
    if (this.readOnly) throw new Error("工作区只读");
    return this.writes.run(this.durablePath, async () => {
      const entry = (await this.readActive()).find(item => item.document.id === id);
      if (!entry && this.personal) return this.personal.change(id, action, body);
      if (!entry || entry.start === undefined) throw new Error("未找到可编辑的记忆块");
      if (action === "delete") return this.updateBlock(entry);
      const doc = entry.document;
      if (action === "pin") doc.pinned = !doc.pinned;
      else {
        if (!body.trim() || body.length > 8000 || RESERVED_MARKER.test(body) || SENSITIVE_VALUE.test(body)) throw new Error("记忆内容无效");
        doc.body = body.trim();
        doc.title = doc.body.split("\n")[0]!.slice(0,80);
      }
      doc.updatedAt = new Date().toISOString();
      await this.updateBlock(entry, block(doc));
    });
  }

  async search(query: string, limit = 8, reader?: Reader): Promise<MemoryDocument[]> {
    const terms = [...grams(query)];
    const listAll = !query.trim();
    if (!listAll && !terms.length) return [];
    const hits = [];
    for (const document of await this.list()) {
      if (!visible(document, reader)) continue;
      const text = listAll ? "" : `${document.title}\n${document.body}`.toLowerCase();
      const score = terms.reduce((sum, term) => sum + Number(text.includes(term)), 0);
      if (listAll || score) hits.push({ document, score });
    }
    return hits.sort((a, b) => Number(!!b.document.pinned) - Number(!!a.document.pinned) || b.score - a.score || b.document.updatedAt.localeCompare(a.document.updatedAt))
      .slice(0, limit).map(({ document }) => document);
  }

  /** durable 写入 MEMORY.md，daily 按上海时区写入当日文件。 */
  private async append(document: MemoryDocument, occurredAt?: string): Promise<void> {
    const path = document.kind === "durable"
      ? this.durablePath
      : join(this.dailyDir, `${dayInShanghai(occurredAt)}.md`);
    const existing = await readText(path);
    const heading = document.kind === "durable"
      ? "# 共享业务知识"
      : `# ${basename(path, ".md")}`;
    const contents = existing?.trim()
      ? `${existing.trim()}\n\n${block(document)}\n`
      : `${heading}\n\n${block(document)}\n`;
    await atomicWrite(path, contents);
  }

  /** 仅改动目标 Markdown 块。晋升为长期记忆时移除原块，并收拢两侧空行。 */
  private async updateBlock({ path, start, end }: StoredMemory, replacement?: string): Promise<void> {
    if (start === undefined || end === undefined) return;
    const contents = await readText(path);
    if (contents === undefined) throw new Error(`记忆文件不存在: ${path}`);
    const before = contents.slice(0, start);
    const after = contents.slice(end);
    await atomicWrite(path, replacement === undefined
      ? `${before.trimEnd()}\n${after.trimStart()}`
      : before + replacement + after);
  }

  /** 查重和检索共用有效记忆，保留已失效的历史块供原文件存档。 */
  private async readActive(): Promise<StoredMemory[]> {
    const daily = await noLink(this.dailyDir);
    const files = [this.durablePath];
    for (const name of daily ? await readdir(this.dailyDir) : []) {
      const path = join(this.dailyDir, name);
      if (name.endsWith(".md") && path !== this.durablePath) files.push(path);
    }
    const memories = await Promise.all(files.map((path) => this.readFile(path)));
    return memories.flat().filter(({ document }) => document.status === "active");
  }

  /** 解析当前块格式，并兼容早期单条 frontmatter 记忆文件。 */
  private async readFile(path: string): Promise<StoredMemory[]> {
    await noLink(path);
    const text = await readText(path);
    if (text === undefined) return [];

    const entries: StoredMemory[] = [];
    for (const match of text.matchAll(ENTRY_PATTERN)) {
      try {
        const start = match.index ?? 0;
        const metadata = JSON.parse(match[2]!) as Omit<MemoryDocument, "body">;
        entries.push({
          document: { ...metadata, body: match[3]!.trim() },
          path,
          start,
          end: start + match[0].length,
        });
      } catch {
        // 手工编辑损坏的块继续保留在 Markdown 中，但不进入记忆召回。
      }
    }
    if (entries.length > 0) return entries;

    const legacy = text.match(/^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/);
    if (!legacy) return [];
    try {
      const metadata = JSON.parse(legacy[1]!) as {
        id: string;
        title: string;
        status: "active" | "superseded";
        sourceMessageId: string;
        createdAt: string;
      };
      return [{
        path,
        document: {
          id: metadata.id,
          title: metadata.title,
          kind: "durable",
          status: metadata.status,
          createdAt: metadata.createdAt,
          updatedAt: metadata.createdAt,
          sources: [{
            platform: "feishu",
            messageId: metadata.sourceMessageId,
            chatId: "",
            chatType: "unknown",
            scope: "legacy",
          }],
          body: legacy[2]!.trim(),
        },
      }];
    } catch {
      return [];
    }
  }
}
