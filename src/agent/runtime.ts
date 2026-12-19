import type { ChannelPlatform } from "../conversation/channel.js";
import type { MemorySource } from "../memory/store.js";

export interface AgentTurn {
  sessionFile?: string;
  sessionId: string;
  text: string;
  shouldReply?: boolean;
}

export interface IncomingFile {
  name: string;
  data: Buffer;
  quoted?: boolean;
}

export interface AgentTurnRequest {
  scopeId: string;
  channelPlatform: ChannelPlatform;
  sessionFile?: string;
  prompt: string;
  attachments?: IncomingFile[];
  source: MemorySource;
  history?: ConversationHistoryReader;
  allowScheduling?: boolean;
  deadlineAt?: number;
  signal?: AbortSignal;
  onToolFinished?: (name: string, failed: boolean, durationMs?: number) => void;
  onProgress?: (text: string) => void;
}

export interface ExternalContextEntry {
  scope: string;
  customType: string;
  content: string;
  details?: unknown;
}

export interface ConversationHistoryRequest {
  limit: number;
  pageToken?: string;
}

export interface ConversationHistoryPage {
  messages: Array<{
    messageId: string;
    sender: string;
    createTime?: string;
    messageType: string;
    text: string;
  }>;
  hasMore: boolean;
  pageToken?: string;
}

export type ConversationHistoryReader = (
  request: ConversationHistoryRequest,
) => Promise<ConversationHistoryPage>;

export interface AgentRuntime {
  /** 执行一个可持久化的文本回合；同 scope 的并发追问由具体实现负责归并。 */
  run(request: AgentTurnRequest): Promise<AgentTurn>;
  /** 向已有逻辑会话追加外部结果，不触发新的模型回合。 */
  appendExternalContext?(entry: ExternalContextEntry): Promise<void>;
}

export class DisabledAgent implements AgentRuntime {
  constructor(private readonly agentName = "LarkMesh") {}

  async run(): Promise<AgentTurn> {
    return { sessionId: "disabled", text: `${this.agentName} 的模型尚未配置，请在 Runtime 中配置 PI_* 环境变量并启用 PI_ENABLED。` };
  }
}
