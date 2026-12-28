import { randomUUID } from "node:crypto";
import { atomicWrite, readText, WriteQueue } from "../storage.js";
import { ConfigError } from "../config.js";

export interface Notice {
  id: string;
  time: number;
  read: boolean;
  kind: "chat" | "scheduled" | "approval";
  title: string;
  state: "completed" | "failed" | "stopped" | "pending";
  threadId?: string;
  jobId?: string;
  requestId?: string;
}
type NewNotice = Omit<Notice, "id" | "time" | "read">;

/** 本机通知不复制对话正文、工具参数和审批内容。审批有效性始终取自实时请求。 */
export class Notifications {
  private state: { desktop: boolean; items: Notice[] } = { desktop: false, items: [] };
  private readonly writes = new WriteQueue();
  constructor(
    private file: string,
    private notify?: (id: string, title: string) => void,
  ) {}

  async load() {
    const raw = await readText(this.file);
    if (raw) this.state = JSON.parse(raw);
  }
  list() {
    return this.state.items;
  }
  snapshot() {
    return { ...this.state, available: !!this.notify, unread: this.state.items.filter((item) => !item.read).length };
  }
  private persist() {
    return this.writes.run(this.file, () => atomicWrite(this.file, JSON.stringify(this.state)));
  }
  publish(input: NewNotice) {
    const notice: Notice = { ...input, id: randomUUID(), time: Date.now(), read: false };
    this.state.items.unshift(notice);
    this.state.items.splice(200);
    void this.persist().catch(() => console.warn("通知保存失败"));
    if (this.state.desktop) {
      try {
        this.notify?.(notice.id, notice.title);
      } catch {
        console.warn("系统通知未送达");
      }
    }
  }
  approval(requestId: string, type: string) {
    this.publish({ kind: "approval", title: type + "需要审批", state: "pending", requestId });
  }
  async update(b: Record<string, unknown>) {
    if (b.action === "desktop") this.state.desktop = b.enabled === true;
    else if (b.action === "readAll") for (const item of this.list()) item.read = true;
    else if (b.action === "read") {
      const item = this.list().find((n) => n.id === b.id);
      if (item) item.read = true;
    } else throw new ConfigError("通知操作无效");
    await this.persist();
  }
  flush() {
    return this.writes.run(this.file, async () => {});
  }
}
