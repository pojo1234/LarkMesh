import { BotSettingsStore, applyBotSettings, describeBotSettings, parseBotSettings, settingsFor } from "./admin/bot-settings.js";
import { createShutdown } from "./shutdown.js";
import { createAdminHandler } from "./admin/http.js";
import { AdminStore } from "./admin/store.js";
import { accessFor, channels } from "./admin/policy.js";
import type { MemorySource } from "./memory/store.js";
import { DingtalkGateway } from "./dingtalk/client.js";
import { createDingtalkDirectoryTool } from "./tools/dingtalk/directory.js";
import { createDingtalkAiTableTool, createDingtalkSheetsTool } from "./tools/dingtalk/tables.js";
import { createDingtalkImTool } from "./tools/dingtalk/im.js";
import type { ChannelPlatform } from "./conversation/channel.js";
import { ChannelLifecycle } from "./conversation/channel-lifecycle.js";
import type { ToolFactory } from "./tools/types.js";
import { createServer, type ServerResponse } from "node:http";
import { stat } from "node:fs/promises";
import { PiAgent } from "./agent/pi.js";
import { DisabledAgent } from "./agent/runtime.js";
import { resolve } from "node:path";
import { ServiceSettingsStore } from "./admin/service-settings.js";
import { createDatabase, verifyDatabase } from "./database.js";
import { PostgresConversationStore } from "./conversation/repository.js";
import { FeishuGateway } from "./feishu/client.js";
import { normalizeBotAddedEvent, normalizeFeishuEvent } from "./feishu/events.js";
import { conversationInstructions } from "./conversation/instructions.js";
import { createFeishuTools } from "./tools/feishu/index.js";
import { createWecomToolsForGateway } from "./tools/wecom/index.js";
import { createToolFactory } from "./tools/index.js";
import { MemoryStore } from "./memory/store.js";
import { MessageService } from "./conversation/service.js";
import { ScheduledTaskRunner, ScheduledTaskScheduler, type ScheduledPublisher } from "./scheduled/scheduler.js";
import { ScheduledJobService } from "./scheduled/service.js";
import { PostgresScheduledStore } from "./scheduled/store.js";
import { SelectionRequests } from "./interaction/selection.js";
import { createSelectionTool } from "./tools/selection.js";
import { createSendAttachmentTool } from "./tools/attachment.js";
import { WorkspaceFiles } from "./tools/workspace-files.js";
import { initDataPaths } from "./storage.js";
import { PostgresEventClaimStore } from "./conversation/claims.js";
import { WecomGateway } from "./wecom/client.js";

// 加载配置
const services = await ServiceSettingsStore.open(resolve(process.env.LARKMESH_DATA_DIR ?? ".data"));
const config = services.load(process.env);
if (config.workspace) {
  const [workspace, skills] = await Promise.all([
    stat(config.workspace.rootDir),
    config.workspace.skillsDir ? config.workspace.skillsDir ? stat(config.workspace.skillsDir) : undefined : undefined,
  ]);
  if (!workspace.isDirectory() || (skills && !skills.isDirectory())) {
    throw new Error("配置的 Workspace 和 Skill 路径必须都是目录");
  }
}
const database = createDatabase(config.databaseUrl, config.databaseSslMode);
await verifyDatabase(database);
const adminStore = new AdminStore(database);
let policy = await adminStore.loadPolicy().catch((error: { code?: string }) => {
  if (error.code !== "42P01") throw error;
  console.warn("管理后台未初始化，请执行 004_create_admin_console.sql 后重启");
  return undefined;
});
const paths = await initDataPaths(config.dataDir, false);
const botSettings = await BotSettingsStore.open(paths.root);
for (const channel of channels) {
  const saved = botSettings.get(channel);
  if (saved) applyBotSettings(config, channel, saved);
}

function configured(channel: ChannelPlatform): boolean {
  const { id, secret } = settingsFor(config, channel);
  return Boolean(id && secret);
}

const enabled = (channel: ChannelPlatform) => configured(channel) &&
  (policy?.settings[channel].enabled ?? config[channel].enabled);
const access = (source: Pick<MemorySource, "platform" | "chatId" | "senderOpenId">) =>
  enabled(source.platform) && (!policy || accessFor(policy.settings, source));
const connections = new ChannelLifecycle<{
  feishu: FeishuGateway;
  wecom: WecomGateway;
  dingtalk: DingtalkGateway;
}>((channel) => console.error("渠道连接启动或关闭失败", { channel }));
const recordActivity = policy ? adminStore.record.bind(adminStore) : undefined;
const conversations = new PostgresConversationStore(database);
const scheduledStore = new PostgresScheduledStore(database);
const events = new PostgresEventClaimStore(database);
const scheduledJobs = new ScheduledJobService(scheduledStore);
const memory = new MemoryStore(paths.memory, paths.longTermMemory);
const workspaceRoot = config.workspace?.rootDir ?? paths.workspaces;
const workspaceFiles = new WorkspaceFiles(workspaceRoot);
const selections = new SelectionRequests();

function currentGateway<K extends ChannelPlatform>(channel: K) {
  const gateway = connections.get(channel);
  if (!gateway || !enabled(channel)) throw new Error("当前渠道未启用");
  return gateway;
}

const tools: ToolFactory = (current) => {
  const request = current();
  const platform = request.channelPlatform;
  const feishu = platform === "feishu" ? currentGateway("feishu") : undefined;
  const wecom = platform === "wecom" ? currentGateway("wecom") : undefined;
  const dingtalk = platform === "dingtalk" ? currentGateway("dingtalk") : undefined;
  const base = createToolFactory(
    memory,
    scheduledJobs,
    feishu ? createFeishuTools(feishu, workspaceRoot) : [],
    wecom ? (source) => createWecomToolsForGateway(wecom, source) : undefined,
    (source) => createSendAttachmentTool(workspaceFiles, (kind, name, data) => {
      const message = source();
      if (message.platform === "dingtalk") return currentGateway("dingtalk").sendAttachment({
        id: message.chatId, kind: message.chatType === "p2p" ? "dm" : "group",
      }, kind, name, data);
      if (message.platform === "wecom") return currentGateway("wecom").replyAttachment(message.messageId, kind, name, data);
      return currentGateway("feishu").replyAttachment(message.messageId, kind, name, data, message.scope.startsWith("topic:"));
    }),
  )(current);
  if (dingtalk) {
    const source = () => current().source;
    base.push(createDingtalkDirectoryTool(dingtalk), createDingtalkSheetsTool(dingtalk, source), createDingtalkAiTableTool(dingtalk, source));
    if (request.allowScheduling === false) return base;
    base.push(createDingtalkImTool(dingtalk, source));
    if (!config.dingtalk.cardsEnabled) return base;
  }
  if (request.allowScheduling === false) return base;
  return [...base, createSelectionTool(selections, current, (source, card) => {
    if (source.platform === "dingtalk") return currentGateway("dingtalk").publishSelection({
      id: source.chatId, kind: source.chatType === "p2p" ? "dm" : "group",
    }, card);
    if (source.platform === "wecom") return currentGateway("wecom").publishSelection(source.messageId, card);
    return currentGateway("feishu").publishSelection(source.messageId, card, source.scope.startsWith("topic:"));
  })];
};
const agent = config.pi.enabled
  ? new PiAgent(
    config.pi,
    paths,
    config.skillsDir,
    conversations,
    tools,
    (channel) => conversationInstructions(config.agentName, services.assistantInstructions, channel),
    config.workspace,
  )
  : new DisabledAgent(config.agentName);
const publishers = new Map<ChannelPlatform, ScheduledPublisher>(channels.map((channel) => [
  channel, { sendScheduled: (target, message) => currentGateway(channel).sendScheduled(target, message) },
]));
const scheduler = new ScheduledTaskScheduler(
  scheduledStore, scheduledJobs,
  new ScheduledTaskRunner(scheduledStore, agent, publishers, access, recordActivity),
  1_000, enabled,
);

function createMessageService(channel: FeishuGateway | WecomGateway | DingtalkGateway, botId = "") {
  return new MessageService(agent, channel, {
    memory, conversations, scheduled: scheduledStore, events, access, recordActivity, transcription: config.transcription,
  }, config.agentName, botId, (scope) => selections.isWaiting(channel.platform, scope));
}

function reconcileChannels(): void {
  for (const channel of channels) {
    if (!enabled(channel)) {
      connections.disable(channel);
      selections.cancelChannel(channel);
    }
  }
  if (enabled("feishu")) connections.enable("feishu", () => new FeishuGateway({ ...config.feishu, enabled: true }, config.agentName), async (gateway, current) => {
    const botOpenId = await gateway.resolveBotOpenId();
    if (!current()) return;
    const service = createMessageService(gateway);
    gateway.start({
      onSelection: (userId, token) => current() ? selections.select({ platform: "feishu", userId, token }) : "unavailable",
      onBotAdded: async (raw) => {
        const event = normalizeBotAddedEvent(raw);
        if (current() && access({ platform: "feishu", chatId: event.chatId })) await service.handleBotAdded(event);
      },
      onMessage: async (raw) => { if (current()) await service.handle(normalizeFeishuEvent(raw, botOpenId)); },
    });
  });
  if (enabled("wecom")) connections.enable("wecom", () => new WecomGateway({ ...config.wecom, enabled: true }, config.agentName), (gateway, current) => {
    const service = createMessageService(gateway, config.wecom.botId);
    gateway.start({
      onSelection: (userId, token) => current() ? selections.select({ platform: "wecom", userId, token }) : "unavailable",
      onMessage: async (message) => { if (current()) await service.handle(message); },
      onEnterChat: async (chatId, fromUserId) => {
        if (current() && access({ platform: "wecom", chatId, senderOpenId: fromUserId })) {
          await service.handleWecomEnterChat(chatId, fromUserId);
        }
      },
    });
  });
  if (enabled("dingtalk")) connections.enable("dingtalk", () => new DingtalkGateway(config.dingtalk), (gateway, current) => {
    const service = createMessageService(gateway, gateway.robotCode);
    gateway.start(
      async (message) => { if (current()) await service.handle(message); },
      (userId, token) => current() ? selections.select({ platform: "dingtalk", userId, token }) : "unavailable",
    );
  });
  if (config.pi.enabled && channels.some(enabled)) scheduler.start();
  else scheduler.stop();
}

const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
};

const admin = createAdminHandler({
  available: policy !== undefined,
  canEnable: configured,
  botSettings: {
    describe: (channel) => describeBotSettings(config, channel, Boolean(botSettings.get(channel))),
    async save(channel, input) {
      const next = await botSettings.update(channel, (saved) =>
        parseBotSettings(channel, input, saved ?? settingsFor(config, channel)));
      const changed = JSON.stringify(settingsFor(config, channel)) !== JSON.stringify(next);
      applyBotSettings(config, channel, next);
      if (changed) {
        connections.disable(channel);
        selections.cancelChannel(channel);
      }
      reconcileChannels();
      return describeBotSettings(config, channel, true);
    },
  },
  serviceSettings: {
    describe: () => services.describe(config),
    save: (section, input) => services.save(section, input, config),
    testModel: (input) => services.testModel(input, config),
  },
  store: adminStore,
  jobs: scheduledStore,
  service: scheduledJobs,
  snapshot: () => policy!,
  apply: (snapshot) => {
    if (!policy || snapshot.revision > policy.revision) {
      policy = snapshot;
      reconcileChannels();
    }
  },
  runtime: () => ({
    agentName: config.agentName,
    channels: channels.map((id) => ({
      id,
      configured: configured(id),
      enabled: enabled(id),
      state: !enabled(id) ? "idle" : !connections.get(id) ? "failed"
        : id === "feishu" ? connections.get(id)?.connectionState ?? "connecting"
        : connections.get(id)?.isConnected ? "connected" : "connecting",
      cards: id === "dingtalk" ? config.dingtalk.cardsEnabled : undefined,
    })),
    model: { enabled: config.pi.enabled, provider: config.pi.provider, modelId: config.pi.modelId, thinking: config.pi.thinkingLevel, vision: config.pi.vision },
    scheduler: config.pi.enabled && channels.some(enabled),
  }),
});

const server = createServer(async (request, response) => {
  try {
    if (await admin(request, response)) return;
    if (request.method === "GET" && request.url === "/health") return json(response, 200, { status: "ok" });
    if (request.method === "GET" && request.url === "/ready") {
      return json(response, 200, {
        status: "ready",
        piEnabled: config.pi.enabled,
        feishuEnabled: enabled("feishu"),
        wecomEnabled: enabled("wecom"),
        wecomConnected: connections.get("wecom")?.isConnected ?? false,
        wecomAuthenticated: connections.get("wecom")?.isAuthenticated ?? false,
        dingtalkEnabled: enabled("dingtalk"),
        dingtalkConnected: connections.get("dingtalk")?.isConnected ?? false,
        schedulerEnabled: config.pi.enabled && channels.some(enabled),
      });
    }
    return json(response, 404, { error: "not_found" });
  } catch (error) {
    console.error("request failed", error);
    return json(response, 400, { error: error instanceof Error ? error.message : "bad_request" });
  }
});

server.listen(config.port, config.host, () => {
  console.info(`LarkMesh listening on ${config.host}:${config.port}`, { dataDir: config.dataDir });
  reconcileChannels();
});

const shutdown = createShutdown(server, [
  () => scheduler.stop(),
  ...channels.map((channel) => () => {
    selections.cancelChannel(channel);
    connections.disable(channel);
  }),
], () => database.end());
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
