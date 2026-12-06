import { join } from "node:path";
import { atomicWrite, readJson, stableId, type DataPaths } from "./storage.js";

export type ChatMode = "group" | "topic";

export interface SessionBinding {
  scope: string;
  sessionId: string;
  sessionFile?: string;
  generation: number;
  updatedAt: string;
}

export class ConversationStore {
  constructor(private readonly paths: DataPaths) {}

  readBinding(scope: string): Promise<SessionBinding | undefined> {
    return readJson<SessionBinding>(this.bindingPath(scope));
  }

  async ensureBinding(scope: string): Promise<SessionBinding> {
    const existing = await this.readBinding(scope);
    if (existing) return existing;
    const binding: SessionBinding = {
      scope,
      sessionId: "pending",
      generation: 0,
      updatedAt: new Date().toISOString(),
    };
    await this.writeBinding(binding);
    return binding;
  }

  async resetBinding(scope: string): Promise<SessionBinding> {
    const current = await this.readBinding(scope);
    const binding: SessionBinding = {
      scope,
      sessionId: "pending",
      generation: (current?.generation ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    await this.writeBinding(binding);
    return binding;
  }

  writeBinding(binding: SessionBinding): Promise<void> {
    return atomicWrite(this.bindingPath(binding.scope), JSON.stringify(binding, null, 2));
  }

  readChatMode(chatId: string): Promise<ChatMode | undefined> {
    return readJson<ChatMode>(join(this.paths.chats, `${stableId(chatId)}.json`));
  }

  writeChatMode(chatId: string, mode: ChatMode): Promise<void> {
    return atomicWrite(join(this.paths.chats, `${stableId(chatId)}.json`), JSON.stringify(mode));
  }

  private bindingPath(scope: string): string {
    return join(this.paths.bindings, `${stableId(scope)}.json`);
  }
}
