import { randomUUID } from "node:crypto";
import type { MemorySource } from "../memory/store.js";

export interface SelectionCard {
  id: string;
  question: string;
  options: Array<{ label: string; token: string }>;
}

export interface SelectionClick {
  platform: MemorySource["platform"];
  userId: string;
  token: string;
}

interface Option {
  label: string;
  value: string;
}

type SelectionResult =
  | { status: "selected"; selection: Option }
  | { status: "expired" | "cancelled" };

interface PendingSelection {
  source: MemorySource;
  finish(result: SelectionResult): void;
  options: Map<string, Option>;
}

/** 单进程内让当前 Tool 等待卡片回调，并保证一次请求只结算一次。 */
export class SelectionRequests {
  private readonly pending = new Map<string, PendingSelection>();

  isWaiting(platform: MemorySource["platform"], scope: string): boolean {
    return [...this.pending.values()].some((entry) => entry.source.platform === platform && entry.source.scope === scope);
  }

  cancelChannel(platform: MemorySource["platform"]): void {
    for (const entry of this.pending.values()) {
      if (entry.source.platform === platform) entry.finish({ status: "cancelled" });
    }
  }

  async request(
    source: MemorySource,
    question: string,
    options: Option[],
    timeoutMs: number,
    publish: (card: SelectionCard) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<SelectionResult> {
    if (!source.senderOpenId) throw new Error("无法识别请求选择的用户");
    if (signal?.aborted) return { status: "cancelled" };
    if (this.isWaiting(source.platform, source.scope)) throw new Error("当前会话已经有一张待选择卡片");
    if (!question.trim() || options.some(({ label, value }) => !label.trim() || !value.trim())) {
      throw new Error("问题、选项名称和选项值不能为空");
    }
    if (options.length < 2 || options.length > 6 || new Set(options.map(({ value }) => value)).size !== options.length) {
      throw new Error("需要 2 至 6 个值互不相同的选项");
    }

    const id = randomUUID();
    const byToken = new Map(options.map((option, index) => [`${id}:${index}`, option]));
    return new Promise<SelectionResult>((resolve, reject) => {
      const cleanup = () => {
        if (!this.pending.delete(id)) return false;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const finish = (result: SelectionResult) => {
        if (cleanup()) resolve(result);
      };
      const onAbort = () => finish({ status: "cancelled" });
      const timer = setTimeout(() => finish({ status: "expired" }), timeoutMs);
      this.pending.set(id, { source, options: byToken, finish });
      signal?.addEventListener("abort", onAbort, { once: true });

      const card = { id, question, options: [...byToken].map(([token, { label }]) => ({ token, label })) };
      void Promise.resolve().then(() => this.pending.has(id) ? publish(card) : undefined).catch((error: unknown) => {
        if (cleanup()) reject(error);
      });
    });
  }

  /** 卡片回调只使用服务端保存的选项值，并核对所属渠道与请求用户。 */
  select(click: SelectionClick): "selected" | "unavailable" | "forbidden" {
    const id = click.token.split(":", 1)[0]!;
    const entry = this.pending.get(id);
    const selection = entry?.options.get(click.token);
    if (!entry || !selection || entry.source.platform !== click.platform) return "unavailable";
    if (entry.source.senderOpenId !== click.userId) return "forbidden";
    entry.finish({ status: "selected", selection });
    return "selected";
  }
}
