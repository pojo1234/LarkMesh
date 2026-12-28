import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readdir, rm, mkdir } from "node:fs/promises";
import type { Notifications } from "./notifications.js";
import { ConfigError } from "../config.js";
import { runInSession, type ConversationRepository } from "../conversation/repository.js";
import { atomicWrite, readText, stableId, WriteQueue } from "../storage.js";
import type { ChatRunner, ChatEvent, ChatInput } from "../agent/debug.js";
import type { AgentRuntime } from "../agent/runtime.js";
import { type Activity, toolActivity } from "../activity.js";
import type { MessageSource } from "../channels/channel.js";

interface Turn {
  runId?: string;
  startedAt?: number;
  error?: string;
  question: string;
  answer: string;
  state: string;
  file?: string;
  ms: number;
  tokens: number;
  tools: Extract<ChatEvent, { type: "tool" }>[];
}
interface Thread {
  id: string;
  turns: Turn[];
  updated: number;
  title?: string;
  pinned?: boolean;
}
export function webSource(id: string): MessageSource {
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new ConfigError("会话编号无效");
  return {
    platform: "web",
    scope: "web:" + id,
    messageId: randomUUID(),
    chatId: id,
    chatType: "p2p",
    senderOpenId: "local",
  };
}

export class WebChat {
  private running = new Map<string, { controller: AbortController; turn: Turn; finished: Promise<void> }>();
  private stopping = false;
  private threads = new Map<string, Thread>();
  private queue = new WriteQueue();
  constructor(
    private root: string,
    private store: ConversationRepository,
    private record: (event: Activity) => void,
    private notices: Notifications,
  ) {}
  private path(id: string) {
    webSource(id);
    return join(this.root, id + ".json");
  }
  async load() {
    await mkdir(this.root, { recursive: true });
    for (const file of await readdir(this.root)) {
      if (!file.endsWith(".json")) continue;
      const data: Thread = JSON.parse((await readText(this.path(file.slice(0, -5))))!);
      const last = data.turns.at(-1);
      if (last?.state === "生成中" || last?.state === "停止中") {
        last.state = "已中断";
        last.error = "上次服务异常退出，请核对已执行的工具操作后再继续。";
        await this.save(data);
        this.notices.publish({ kind: "chat", state: "failed", threadId: data.id, title: "上次的对话任务已中断" });
      } else this.threads.set(data.id, data);
    }
  }
  exists(id: string, scope: string) {
    return this.threads.has(id) && scope === "web:" + id;
  }
  list() {
    return [...this.threads.values()].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updated - a.updated);
  }
  private async save(thread: Thread) {
    await atomicWrite(this.path(thread.id), JSON.stringify(thread));
    this.threads.set(thread.id, thread);
  }
  async create(title: string) {
    const id = randomUUID();
    await this.save({ id, title: title.trim().slice(0, 80) || "新对话", updated: Date.now(), turns: [] });
    return id;
  }
  isRunning(id: string) {
    return this.running.has(id);
  }

  active() {
    return Array.from(this.running, ([id, { turn }]) => ({
      id,
      runId: turn.runId,
      startedAt: turn.startedAt,
      title: this.threads.get(id)?.title || turn.question.slice(0, 70),
      tool: turn.tools.find((t) => t.failed == null)?.name,
      tools: turn.tools.length,
      stopping: turn.state === "停止中",
    }));
  }

  // 仅增量返回当前轮或新增的定时消息，避免轮询全部会话。
  progress(id: string, count: number, updated: number) {
    const thread = this.threads.get(id);
    if (!thread) return { missing: true };
    const active = this.running.get(id);
    if (!active && updated === thread.updated && count === thread.turns.length) return { unchanged: true };
    const offset = Math.max(0, Math.min(Math.trunc(count), thread.turns.length) - 1);
    const turns = thread.turns.slice(offset);
    if (active && turns.at(-1) === active.turn) active.turn.ms = Date.now() - active.turn.startedAt!;
    return { offset, turns, title: thread.title, updated: thread.updated, pinned: thread.pinned };
  }

  cancel(id: string, runId: string) {
    const run = this.running.get(id);
    if (!run || !runId || run.turn.runId !== runId) throw new ConfigError("本轮已结束，请刷新状态");
    if (run.turn.state === "生成中") {
      run.turn.state = "停止中";
      run.controller.abort();
    }
  }

  async stop() {
    this.stopping = true;
    for (const run of this.running.values()) run.controller.abort();
    await Promise.allSettled([...this.running.values()].map((run) => run.finished));
  }

  change(id: string, action: string, title: string) {
    if (this.isRunning(id)) throw new ConfigError("请先停止该会话的生成");
    if (!["pin", "rename", "delete"].includes(action)) throw new ConfigError("未知会话操作");
    return this.queue.run(id, async () => {
      const thread = this.threads.get(id);
      if (!thread) throw new ConfigError("会话不存在");
      if (action === "delete") {
        const { scope } = webSource(id);
        await this.store.sessions.run(scope, () => this.store.resetBinding(scope));
        await rm(this.path(id));
        this.threads.delete(id);
      } else
        await this.save({
          ...thread,
          updated: Math.max(thread.updated + 1, Date.now()),
          ...(action === "pin" ? { pinned: !thread.pinned } : { title: title.slice(0, 80) }),
        });
    });
  }
  deliver(id: string, answer: string) {
    return this.queue.run(id, async () => {
      const thread = this.threads.get(id);
      if (!thread) throw new Error("会话已删除");
      const turn = { question: "定时任务", answer, state: "完成", ms: 0, tokens: 0, tools: [] };
      await this.save({ ...thread, updated: Math.max(thread.updated + 1, Date.now()), turns: [...thread.turns, turn] });
      return { messageId: randomUUID() };
    });
  }
  /** 原有 NDJSON 客户端仍可收流，断开只结束订阅，不再拥有任务的取消权。 */
  runner(id: string, agent: AgentRuntime): ChatRunner {
    return async (input, signal, send) => {
      const job = this.launch(id, agent, input, (event) => {
        if (!signal.aborted) send(event);
      });
      await job.accepted;
      await job.finished;
    };
  }

  launch(
    id: string,
    agent: AgentRuntime,
    input: ChatInput,
    send: (event: ChatEvent) => void = () => {},
  ) {
    const source = webSource(id);
    const { scope } = source;
    if (this.stopping) throw new ConfigError("服务正在停止");
    if (this.running.has(id)) throw new ConfigError("当前会话正在生成，可切换至其他会话");
    const controller = new AbortController();
    const signal = controller.signal;
    const turn: Turn = {
      runId: source.messageId,
      startedAt: Date.now(),
      question: input.prompt,
      file: input.file?.name,
      answer: "",
      state: "生成中",
      tokens: 0,
      ms: 0,
      tools: [],
    };
    let ready!: () => void;
    const accepted = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const finished = this.queue
      .run(id, async () => {
        const previous = this.threads.get(id);
        const thread: Thread = {
          ...previous,
          id,
          turns: [...(previous?.turns ?? []), turn],
          updated: Math.max((previous?.updated ?? 0) + 1, Date.now()),
        };
        // 持久化接收凭据后才运行工具。意外退出不自动重放有副作用的回合。
        await this.save(thread);
        ready();
        const checkpoints = new WriteQueue();
        let saving = false;
        const interval = setInterval(() => {
          if (saving) return;
          saving = true;
          turn.ms = Date.now() - turn.startedAt!;
          void checkpoints
            .run(id, () => this.save(thread))
            .catch(() => console.warn("对话进度暂存失败"))
            .finally(() => {
              saving = false;
            });
        }, 5000);
        try {
          const result = await runInSession(
            this.store,
            scope,
            (sessionFile) =>
              agent.run({
                sessionFile,
                scopeId: stableId(scope),
                source,
                signal,
                prompt: input.prompt,
                attachments: input.file ? [input.file] : undefined,
                onToolFinished: toolActivity(this.record, source),
                onEvent(event) {
                  if (signal.aborted) return;
                  if (event.type === "tool") {
                    const tool = turn.tools.find((t) => t.id === event.id);
                    if (tool) Object.assign(tool, event);
                    else turn.tools.push({ ...event });
                  }
                  if (event.type === "delta") turn.answer += event.text;
                  send(event);
                },
              }),
            signal,
          );
          turn.answer = result.text;
          turn.tokens = result.tokens ?? 0;
          turn.state = "完成";
        } catch (error) {
          turn.state = signal.aborted ? (this.stopping ? "已中断" : "已停止") : "失败";
          turn.error = signal.aborted
            ? "已执行的工具操作不会撤销。"
            : "本轮未完成，请检查模型连接、工具权限或附件格式。";
          throw error;
        } finally {
          clearInterval(interval);
          turn.ms = Date.now() - turn.startedAt!;
          thread.updated = Math.max(thread.updated + 1, Date.now());
          this.record({
            channel: "web",
            scope,
            kind: "message",
            reference: source.messageId,
            operation: "conversation",
            status: turn.state === "完成" ? "completed" : "failed",
            durationMs: turn.ms,
          });
          await checkpoints.run(id, () => this.save(thread));
        }
        send({ type: "done", text: turn.answer, tokens: turn.tokens });
      })
      .finally(() => {
        this.running.delete(id);
      });
    // 始终处理后台失败；错误不携带上游响应、密钥或用户输入。
    void finished.then(
      () => {
        this.notices.publish({ kind: "chat", state: "completed", threadId: id, title: "Web Chat 已完成" });
      },
      () => {
        const stopped = signal.aborted;
        this.notices.publish({
          kind: "chat",
          state: stopped ? "stopped" : "failed",
          threadId: id,
          title: stopped ? "Web Chat 已停止" : "Web Chat 执行失败",
        });
      },
    );
    this.running.set(id, { controller, turn, finished });
    return { runId: turn.runId, accepted: Promise.race([accepted, finished]), finished };
  }
}
