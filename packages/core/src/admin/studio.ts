import type { TaskCenter } from "./task-center.js";
import type { SessionCenter } from "./session-center.js";
import type { Notifications } from "./notifications.js";
import type { WorkspaceAccess } from "../workspace.js";
import type { ChatInput } from "../agent/debug.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { ConfigError } from "../config.js";
import type { MemoryStore } from "../memory/store.js";
import { WriteQueue, atomicWrite, readText } from "../storage.js";
import { WebChat, webSource } from "./web-chat.js";
import { McpBridge, testServer, type ServerConfig } from "./mcp.js";
import { SkillLibrary } from "./skills.js";
import type { WorkspaceBrowser } from "./files.js";
import type { Models } from "./models.js";
import type { AgentRuntime } from "../agent/runtime.js";

type Usage = { date: string; channel: string; model: string; calls: number; tokens: number };
type State = { setup: boolean; disabled: string[]; servers: ServerConfig[] };
const s = (value: unknown) => (typeof value === "string" ? value : "");

export class Studio {
  private queue = new WriteQueue();
  private state: State = { setup: false, disabled: [], servers: [] };
  private totals: Usage[] = [];
  private skills: SkillLibrary;
  private mcp = new McpBridge(() => this.state.servers);
  constructor(
    private root: string,
    private chat: WebChat,
    private models: Models,
    private memory: MemoryStore,
    private files: WorkspaceBrowser,
    private installed: () => { name: string }[],
    private agent: (id: string) => AgentRuntime,
    readonly tasks: TaskCenter,
    private notices: Notifications,
    private sessions: SessionCenter,
    private access: WorkspaceAccess,
  ) {
    this.skills = new SkillLibrary(root);
    this.mcp.onRequest = (id) => notices.approval(id, "MCP 工具");
  }
  async load() {
    this.state = JSON.parse((await readText(join(this.root, "settings.json"))) ?? "null") ?? this.state;
    this.totals = JSON.parse((await readText(join(this.root, "usage.json"))) ?? "[]");
    await Promise.all([this.skills.list(), this.chat.load(), this.models.load()]);
  }
  get extensions() {
    return {
      directory: this.skills.directory,
      disabled: this.state.disabled,
      tools: this.mcp.tools.bind(this.mcp),
      usage: (channel: string, model: string, tokens: number) => {
        const date = new Date().toISOString().slice(0, 10);
        let entry = this.totals.find((t) => t.channel === channel && t.model === model && t.date === date);
        if (!entry) this.totals.push((entry = { date, channel, model, calls: 0, tokens: 0 }));
        entry.calls++;
        entry.tokens += Number.isFinite(tokens) ? tokens : 0;
        void this.queue
          .run("usage", () => atomicWrite(join(this.root, "usage.json"), JSON.stringify(this.totals)))
          .catch(() => console.error("用量统计写入失败"));
      },
    };
  }
  async stop() {
    this.mcp.stop();
    await this.chat.stop();
    await this.queue.run("usage", async () => {});
  }
  runner(body: Record<string, unknown>) {
    return this.chat.runner(s(body.id), this.agent(s(body.model)));
  }
  async launch(body: Record<string, unknown>, input: ChatInput) {
    const id = s(body.id);
    const run = this.chat.launch(id, this.agent(s(body.model)), input);
    await run.accepted;
    return { id, runId: run.runId };
  }
  async request(route: string, b: Record<string, unknown>) {
    const action = s(b.action),
      id = s(b.id),
      path = s(b.path),
      name = s(b.name);
    switch (route) {
      case "home":
        return {
          setup: this.state.setup,
          usage: this.totals,
          recent: (await this.files.list("outputs", "", true)).entries,
          chats: this.chat
            .list()
            .slice(0, 5)
            .map((t) => ({ id: t.id, title: t.title || t.turns[0]?.question, updated: t.updated })),
        };
      case "tasks":
        return this.tasks.request(b);
      case "market":
        return this.skills.market.request(b);
      case "sessions":
        return this.sessions.request(b);
      case "progress":
        return this.chat.progress(id, Number(b.count) || 0, Number(b.updated) || 0);
      case "cancel":
        return this.chat.cancel(id, s(b.runId));
      case "notifications": {
        if (action) await this.notices.update(b);
        const summary = this.notices.snapshot();
        const pending = [...this.mcp.requests(), ...this.access.snapshot().pending];
        const running = this.chat.active();
        if (b.brief === true)
          return { unread: summary.unread, latest: summary.items[0]?.id, pending: pending.map((p) => p.id), running };
        // 不把会话正文写到通知文件或发送到桌面。仅在本机通知列表显示关联的会话名称。
        const titles = new Map(this.chat.list().map((t) => [t.id, t.title || t.turns[0]?.question.slice(0, 56)]));
        return {
          ...summary,
          items: summary.items.map((n) => ({ ...n, subject: n.threadId ? titles.get(n.threadId) : undefined })),
          running,
          pending,
        };
      }
      case "threads":
        return { threads: this.chat.list(), ...this.models.list(), disabled: this.state.disabled };
      case "thread":
        if (action === "delete") return this.tasks.deleteThread(id);
        return this.chat.change(id, action, s(b.title));
      case "profiles":
        return this.models.list();
      case "model":
        return this.models.update(action, id, b);
      case "files":
        return this.files.list(path, s(b.query));
      case "download":
        return this.files.download(path);
      case "upload":
        return this.files.upload(path, name, s(b.data));
      case "memory": {
        if (!action)
          return {
            items: await this.memory.list(),
            chats: this.chat.list().map((t) => ({ id: t.id, title: t.title || t.turns[0]?.question })),
          };
        try {
          if (action === "add") {
            const visibility = b.visibility === "conversation" || b.visibility === "user" ? b.visibility : "shared";
            if (visibility === "conversation" && !this.chat.exists(id, "web:" + id))
              throw new ConfigError("请先选择会话");
            await this.memory.remember({
              body: s(b.body),
              kind: b.kind === "daily" ? "daily" : "durable",
              visibility,
              source: webSource(id || randomUUID()),
            });
          } else if (action === "pin" || action === "delete" || action === "edit")
            await this.memory.change(id, action, s(b.body));
        } catch {
          throw new ConfigError("请检查记忆范围、只读权限或正文，不能包含密钥或保留标记");
        }
        return;
      }
      case "skills":
        return { managed: await this.skills.list(), disabled: this.state.disabled, installed: this.installed() };
      case "servers":
        return this.state.servers.map(({ config, ...server }) => ({
          ...server,
          transport: config.url ? "HTTP" : "Stdio",
        }));
      case "pending":
        return this.mcp.requests();
      case "approve":
        return this.mcp.answer(id, b.ok === true);
    }
    return this.queue.run("settings", async () => {
      if (route === "setup") this.state.setup = true;
      else if (route === "skill") {
        const disabled = this.state.disabled;
        const toggle = (skill: string, off: boolean) => {
          const index = disabled.indexOf(skill);
          if (index >= 0) disabled.splice(index, 1);
          if (off) disabled.push(skill);
        };
        if (action === "remove") {
          await this.skills.remove(name);
          toggle(name, false);
        } else if (action === "toggle" && name) toggle(name, b.disabled === true);
        else {
          const skill = await this.skills.install(
            {
              name,
              market: s(b.market),
              expected: s(b.expected),
              revision: s(b.revision),
              content: s(b.content),
              zip: s(b.zip),
              github: s(b.github),
              rollback: b.rollback === true,
            },
            this.installed().map((i) => i.name),
          );
          toggle(skill, true);
        }
      } else if (route === "server") {
        const old = this.state.servers.find((item) => item.name === name);
        if (action === "test") {
          const next = await testServer(name, b.config ?? old?.config);
          this.state.servers = [...this.state.servers.filter((item) => item !== old), next];
        } else if (action === "remove") this.state.servers = this.state.servers.filter((item) => item !== old);
        else if (action === "allow" && old && Array.isArray(b.allowed)) {
          const allowed = b.allowed;
          old.allowed = old.tools.filter((tool) => allowed.includes(tool.name)).map((tool) => tool.name);
          old.ask = b.ask !== false;
        } else throw new ConfigError("请检查工具配置");
      } else throw new ConfigError("操作不存在");
      await atomicWrite(join(this.root, "settings.json"), JSON.stringify(this.state));
    });
  }
}
