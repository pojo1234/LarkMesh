import type { ChannelPlatform } from "../conversation/channel.js";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { atomicWrite } from "../storage.js";

export type MemoryKind = "daily" | "durable";

export interface MemorySource {
  platform: ChannelPlatform;
  messageId: string;
  chatId: string;
  chatType: string;
  scope: string;
  senderOpenId?: string;
  rootId?: string;
  threadId?: string;
  occurredAt?: string;
}

export interface MemoryDocument {
  id: string;
  title: string;
  kind: MemoryKind;
  status: "active" | "superseded";
  createdAt: string;
  updatedAt: string;
  sources: MemorySource[];
  body: string;
}

export interface RememberInput {
  title?: string;
  body: string;
  kind: MemoryKind;
  source: MemorySource;
}

export interface RememberResult {
  created: boolean;
  document: MemoryDocument;
}

interface StoredMemory {
  document: MemoryDocument;
  path: string;
  start?: number;
  end?: number;
}

const ENTRY_PATTERN = /<!-- larkmesh-memory\n([\s\S]*?)\n-->\n## [^\n]*\n\n([\s\S]*?)\n<!-- \/larkmesh-memory -->/g;

const grams = (text: string): Set<string> => {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  const tokens = normalized.match(/[a-z0-9_-]{2,}|[\u3400-\u9fff]{2}/g) ?? [];
  return new Set(tokens);
};

const normalizedBody = (value: string): string => value.toLowerCase().replace(/\s+/g, " ").trim();
const SENSITIVE_VALUE = /(?:api[_ -]?key|access[_ -]?token|password|secret|密码|验证码)\s*[:=：]\s*["']?[a-z0-9_./+\-=]{4,}/i;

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

const readText = async (path: string): Promise<string | undefined> => {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const block = (document: MemoryDocument): string => {
  const { body: _body, ...metadata } = document;
  return [
    "<!-- larkmesh-memory",
    JSON.stringify(metadata, null, 2),
    "-->",
    `## ${document.title}`,
    "",
    document.body,
    "<!-- /larkmesh-memory -->",
  ].join("\n");
};

/** 以 Markdown 为存储介质管理共享业务记忆，同时保留机器可解析的来源元数据。 */
export class MemoryStore {
  constructor(
    private readonly dailyDir: string,
    private readonly durablePath = join(dailyDir, "MEMORY.md"),
  ) {}

  /** 校验并写入记忆；相同正文合并来源，daily 可晋升为 durable。 */
  async remember(input: RememberInput): Promise<RememberResult> {
    const body = input.body.trim();
    if (!body) throw new Error("记忆内容不能为空");
    if (body.length > 8_000) throw new Error("单条记忆不能超过 8000 字符");
    if (body.includes("<!-- larkmesh-memory") || body.includes("<!-- /larkmesh-memory -->")) {
      throw new Error("记忆内容包含保留标记");
    }
    if (SENSITIVE_VALUE.test(body)) throw new Error("记忆内容疑似包含凭据或验证码");

    const existing = (await this.readAll()).find(
      ({ document }) => document.status === "active" && normalizedBody(document.body) === normalizedBody(body),
    );
    if (existing) {
      if (!existing.document.sources.some((source) => source.messageId === input.source.messageId)) {
        existing.document.sources.push(input.source);
      }
      existing.document.updatedAt = new Date().toISOString();
      if (input.kind === "durable" && existing.document.kind === "daily") {
        existing.document.kind = "durable";
        await this.remove(existing);
        await this.append(existing.document, input.source.occurredAt);
      } else {
        await this.replace(existing);
      }
      return { created: false, document: existing.document };
    }

    const now = new Date().toISOString();
    const document: MemoryDocument = {
      id: randomUUID(),
      title: (input.title?.trim() || body.split("\n", 1)[0]!).replace(/\s+/g, " ").slice(0, 80),
      kind: input.kind,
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
  async search(query: string, limit = 8): Promise<MemoryDocument[]> {
    const documents = (await this.readAll())
      .map(({ document }) => document)
      .filter((document) => document.status === "active");
    const terms = grams(query);
    return documents
      .map((document) => ({
        document,
        score: [...terms].reduce(
          (sum, term) => sum + (`${document.title}\n${document.body}`.toLowerCase().includes(term) ? 1 : 0),
          0,
        ),
      }))
      .filter(({ score }) => score > 0 || !query.trim())
      .sort(
        (left, right) => right.score - left.score
          || right.document.updatedAt.localeCompare(left.document.updatedAt),
      )
      .slice(0, limit)
      .map(({ document }) => document);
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

  /** 原位替换机器标记块，保留用户手工维护的其他 Markdown 内容。 */
  private async replace(stored: StoredMemory): Promise<void> {
    if (stored.start === undefined || stored.end === undefined) return;
    const contents = await readText(stored.path);
    if (contents === undefined) throw new Error(`记忆文件不存在: ${stored.path}`);
    await atomicWrite(
      stored.path,
      `${contents.slice(0, stored.start)}${block(stored.document)}${contents.slice(stored.end)}`,
    );
  }

  /** 从原文件移除旧块，用于 daily 晋升为 durable 时避免重复记忆。 */
  private async remove(stored: StoredMemory): Promise<void> {
    if (stored.start === undefined || stored.end === undefined) return;
    const contents = await readText(stored.path);
    if (contents === undefined) throw new Error(`记忆文件不存在: ${stored.path}`);
    await atomicWrite(
      stored.path,
      `${contents.slice(0, stored.start).trimEnd()}\n${contents.slice(stored.end).trimStart()}`,
    );
  }

  /** 汇总长期文件和所有每日文件中的可解析记忆。 */
  private async readAll(): Promise<StoredMemory[]> {
    const dailyFiles = (await readdir(this.dailyDir))
      .filter((name) => name.endsWith(".md"))
      .map((name) => join(this.dailyDir, name));
    const files = [...new Set([this.durablePath, ...dailyFiles])];
    const memories = await Promise.all(files.map((path) => this.readFile(path)));
    return memories.flat();
  }

  /** 解析当前块格式，并兼容早期单条 frontmatter 记忆文件。 */
  private async readFile(path: string): Promise<StoredMemory[]> {
    const text = await readText(path);
    if (text === undefined) return [];

    const entries: StoredMemory[] = [];
    for (const match of text.matchAll(ENTRY_PATTERN)) {
      try {
        const start = match.index ?? 0;
        const metadata = JSON.parse(match[1]!) as Omit<MemoryDocument, "body">;
        entries.push({
          document: { ...metadata, body: match[2]!.trim() },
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
