import type { ChannelPlatform } from "./channel.js";

interface Connection {
  stop(): void;
}

/** 每次重开使用新连接，旧连接的回调不参与新会话。 */
export class ChannelLifecycle<Connections extends Record<ChannelPlatform, Connection>> {
  private readonly active: Partial<Connections> = {};

  constructor(private readonly onError: (channel: ChannelPlatform) => void) {}

  get<K extends ChannelPlatform>(channel: K): Connections[K] | undefined {
    return this.active[channel];
  }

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

  disable(channel: ChannelPlatform): void {
    const gateway = this.get(channel);
    if (!gateway) return;
    delete this.active[channel];
    try { gateway.stop(); }
    catch { this.onError(channel); }
  }
}
