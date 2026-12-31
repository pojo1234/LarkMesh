/** 管理单选卡片的等待、回调与取消，在停机时释放等待中的回合。 */
import type { MessageSource, ChannelPlatform } from "../channels/channel.js";
import { randomUUID } from "node:crypto";

/** 企微和钉钉使用相同的按钮标识，兼容旧版发出的卡片。 */
export const selectionKey = (token: string) => `dfsel:${token}`;
export function selectionTokenFromKey(key: unknown): string | undefined {
  return typeof key === "string" ? /^(?:df|lm)sel:(.*)$/s.exec(key)?.[1] : undefined;
}

export interface SelectionCard {
  id: string;
  question: string;
  options: Array<{ label: string; token: string }>;
}

interface SelectionClick {
  platform: ChannelPlatform;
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
  source: MessageSource;
  finish(result: SelectionResult): void;
  options: Map<string, Option>;
}

/** 单进程内让当前 Tool 等待卡片回调，并保证一次请求只结算一次。 */
export class SelectionRequests {
  private closed = false;
  private readonly pending = new Map<string, PendingSelection>();

  /** 判断当前渠道的会话是否已有待选卡片。 */
  isWaiting(platform: MessageSource["platform"], scope: string): boolean {
    return [...this.pending.values()].some((entry) => entry.source.platform === platform && entry.source.scope === scope);
  }

  /** 客户端按钮不可用时，只允许原提问者在同一会话按完整且唯一的选项名回答。 */
  selectLabel(source: MessageSource, label: string) {
    const entry = [...this.pending.values()].find(({ source: origin }) =>
      origin.platform === source.platform && origin.scope === source.scope);
    if (source.platform === "web" || !entry || !source.senderOpenId) return "unavailable";
    if (entry.source.senderOpenId !== source.senderOpenId) return "forbidden";
    const matches = [...entry.options].filter(([, option]) => option.label.trim() === label.trim());
    if (matches.length !== 1) return "invalid";
    return this.select({ platform: source.platform, userId: source.senderOpenId, token: matches[0]![0] });
  }

  /** 渠道停用时结束该渠道的所有等待，释放模型回合。 */
  cancelChannel(platform: ChannelPlatform): void {
    for (const entry of this.pending.values()) {
      if (entry.source.platform === platform) entry.finish({ status: "cancelled" });
    }
  }

  /** 服务关停后不再发新卡片，避免收尾中的回合重新进入等待。 */
  close(): void {
    this.closed = true;
    for (const entry of this.pending.values()) entry.finish({ status: "cancelled" });
  }

  /** 登记选项并投递卡片，在选择、取消或超时时清理等待状态。 */
  async request(
    source: MessageSource,
    question: string,
    options: Option[],
    timeoutMs: number,
    publish: (card: SelectionCard) => Promise<unknown>,
    signal?: AbortSignal,
  ): Promise<SelectionResult> {
    if (!source.senderOpenId) throw new Error("无法识别请求选择的用户");
    if (this.closed || signal?.aborted) return { status: "cancelled" };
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
      /** 仅首个结束请求负责释放定时器和取消监听。 */
      const cleanup = () => {
        if (!this.pending.delete(id)) return false;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        return true;
      };
      /** 点击和超时同时到达时只返回一个结果。 */
      const finish = (result: SelectionResult) => {
        if (cleanup()) resolve(result);
      };
      /** 调用方停止等待时取消卡片选择。 */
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
