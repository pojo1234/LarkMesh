import type { ChannelPlatform } from "./channel.js";

interface Connection {
  stop(): void;
}

/** 每次重开使用新连接，旧连接的回调不参与新会话。 */
export class ChannelLifecycle<Connections extends Record<ChannelPlatform, Connection>> {
  private readonly active: Partial<Connections> = {};

  /** 统一上报连接启停异常，避免单个渠道阻断其他渠道启动。 */
  constructor(private readonly onError: (channel: ChannelPlatform) => void) {}

  /** 读取当前连接，已停用的渠道返回空值。 */
  get<K extends ChannelPlatform>(channel: K): Connections[K] | undefined {
    return this.active[channel];
  }

  /** 按需创建连接，启动失败时只清理本次创建的实例。 */
  enable<K extends ChannelPlatform>(
    channel: K,
    create: () => Connections[K],
    start: (gateway: Connections[K], isCurrent: () => boolean) => void | Promise<void>,
  ): void {
    if (this.get(channel)) return;
    let gateway: Connections[K];
    try { gateway = create(); }
    catch {
      this.onError(channel);
      return;
    }
    this.active[channel] = gateway;
    /** 实例被替换或停用后使原回调失效。 */
    const isCurrent = () => this.active[channel] === gateway;
    void Promise.resolve().then(() => {
      if (isCurrent()) return start(gateway, isCurrent);
    }).catch(() => {
      if (isCurrent()) {
        this.disable(channel);
        this.onError(channel);
      }
    });
  }

  /** 先解除回调绑定，再关闭连接，避免晚到的事件被继续处理。 */
  disable(channel: ChannelPlatform): void {
    const gateway = this.get(channel);
    if (!gateway) return;
    delete this.active[channel];
    try { gateway.stop(); }
    catch { this.onError(channel); }
  }
}
