import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite } from "./storage.js";

export interface MemoryDocument {
  id: string;
  title: string;
  status: "active" | "superseded";
  sourceMessageId: string;
  createdAt: string;
  body: string;
}

const grams = (text: string): Set<string> => {
  const normalized = text.toLowerCase().replace(/\s+/g, " ").trim();
  const tokens = normalized.match(/[a-z0-9_-]{2,}|[\u3400-\u9fff]{2}/g) ?? [];
  return new Set(tokens);
};

export class MemoryStore {
  constructor(private readonly dir: string) {}

  async remember(body: string, sourceMessageId: string): Promise<MemoryDocument> {
    const content = body.trim();
    if (!content) throw new Error("记忆内容不能为空");
    if (content.length > 8_000) throw new Error("单条记忆不能超过 8000 字符");
    const document: MemoryDocument = {
      id: randomUUID(),
      title: content.split("\n", 1)[0]!.slice(0, 80),
      status: "active",
      sourceMessageId,
      createdAt: new Date().toISOString(),
      body: content,
    };
    const metadata = JSON.stringify({ ...document, body: undefined }, null, 2);
    await atomicWrite(join(this.dir, `${document.id}.md`), `---\n${metadata}\n---\n\n${content}\n`);
    return document;
  }

  async search(query: string, limit = 8): Promise<MemoryDocument[]> {
    const files = (await readdir(this.dir)).filter((name) => name.endsWith(".md"));
    const documents = (await Promise.all(files.map((name) => this.read(join(this.dir, name)))))
      .filter((doc): doc is MemoryDocument => doc?.status === "active");
    const terms = grams(query);
    return documents
      .map((doc) => ({
        doc,
        score: [...terms].reduce((sum, term) => sum + (doc.body.toLowerCase().includes(term) ? 1 : 0), 0),
      }))
      .filter(({ score }) => score > 0 || !query.trim())
      .sort((a, b) => b.score - a.score || b.doc.createdAt.localeCompare(a.doc.createdAt))
      .slice(0, limit)
      .map(({ doc }) => doc);
  }

  private async read(path: string): Promise<MemoryDocument | undefined> {
    const text = await readFile(path, "utf8");
    const match = text.match(/^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/);
    if (!match) return undefined;
    try {
      const metadata = JSON.parse(match[1]!) as Omit<MemoryDocument, "body">;
      return { ...metadata, body: match[2]!.trim() };
    } catch {
      return undefined;
    }
  }
}
