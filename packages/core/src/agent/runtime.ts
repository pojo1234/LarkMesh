/** 定义会话服务和调度器调用模型的契约，隔离具体 SDK 类型。 */
import type { MessageSource } from "../channels/channel.js";
import { defaultAssistantName } from "../config.js";

export interface AgentTurn {
  tokens?: number;
  sessionFile?: string;
  /** 只有创建或恢复了模型会话的回合才返回绑定信息。 */
  sessionId?: string;
  text: string;
  shouldReply?: boolean;
}

export interface IncomingFile {
  name: string;
  data: Buffer;
  quoted?: boolean;
}

export interface AgentTurnRequest {
  onEvent?: (event: import("./debug.js").ChatEvent) => void;
  scopeId: string;
  sessionFile?: string;
  prompt: string;
  attachments?: IncomingFile[];
  source: MessageSource;
  history?: ConversationHistoryReader;
  /** 定时回合由调度器统一投递，关闭主动发送和交互工具。 */
  scheduled?: boolean;
  deadlineAt?: number;
  signal?: AbortSignal;
  /** 消息排队或执行期间，原渠道连接是否仍有效。 */
  isCurrent?: () => boolean;
  onToolFinished?: (name: string, failed: boolean, durationMs?: number) => void;
  onProgress?: (text: string) => void;
}

export interface ExternalContextEntry {
  scope: string;
  customType: string;
  content: string;
  details?: unknown;
}

interface ConversationHistoryRequest {
  limit: number;
  pageToken?: string;
}

interface ConversationHistoryPage {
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
  /** 只有运行中的会话可接收追问，无法合并时返回 undefined 交给会话队列。 */
  trySteer?(request: AgentTurnRequest): Promise<AgentTurn> | undefined;
  /** 执行一个可持久化的回合。 */
  run(request: AgentTurnRequest): Promise<AgentTurn>;
  /** 向已有逻辑会话追加外部结果，不触发新的模型回合。 */
  appendExternalContext?(entry: ExternalContextEntry): Promise<void>;
}

/** 模型未启用时提供统一的配置提示。 */
export class DisabledAgent implements AgentRuntime {
  /** 保留助手名称供未启用模型时的提示使用。 */
  constructor(private readonly agentName: string = defaultAssistantName) {}

  /** 返回提示，不创建模型会话。 */
  async run(): Promise<AgentTurn> {
    return { text: `${this.agentName} 的模型尚未配置，请在管理后台配置并启用模型。` };
  }
}
