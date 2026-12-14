import { DingtalkGateway } from "./dingtalk/client.js";
import { createDingtalkDirectoryTool } from "./tools/dingtalk/directory.js";
import { createDingtalkAiTableTool, createDingtalkSheetsTool } from "./tools/dingtalk/tables.js";
import { createDingtalkImTool } from "./tools/dingtalk/im.js";
import type { ChannelPlatform } from "./conversation/channel.js";
import { createServer, type ServerResponse } from "node:http";
import { stat } from "node:fs/promises";
import { PiAgent } from "./agent/pi.js";
import { DisabledAgent } from "./agent/runtime.js";
import { loadConfig } from "./config.js";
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
const config = loadConfig();
if (config.workspace) {
  const [workspace, skills] = await Promise.all([
    stat(config.workspace.rootDir),
    stat(config.workspace.skillsDir),
  ]);
  if (!workspace.isDirectory() || !skills.isDirectory()) {
    throw new Error("配置的 Workspace 和 Skill 路径必须都是目录");
  }
}
const database = createDatabase(config.databaseUrl, config.databaseSslMode);
await verifyDatabase(database);
const paths = await initDataPaths(config.dataDir, false);
const conversations = new PostgresConversationStore(database);
const scheduledStore = new PostgresScheduledStore(database);
const events = new PostgresEventClaimStore(database);
const scheduledJobs = new ScheduledJobService(scheduledStore);
const feishu = new FeishuGateway(config.feishu, config.agentName);
const wecomGateway = config.wecom.enabled
  ? new WecomGateway(config.wecom, config.agentName)
  : undefined;
const dingtalk = config.dingtalk.enabled ? new DingtalkGateway(config.dingtalk) : undefined;
const hasChannel = config.feishu.enabled || config.wecom.enabled || config.dingtalk.enabled;
const memory = new MemoryStore(paths.memory, paths.longTermMemory);
const baseTools = createToolFactory(
  memory,
  scheduledJobs,
  config.feishu.enabled ? createFeishuTools(feishu, config.workspace?.rootDir ?? paths.workspaces) : [],
  wecomGateway
    ? (source) => createWecomToolsForGateway(wecomGateway, source)
    : undefined,
  (source) => createSendAttachmentTool(
    new WorkspaceFiles(config.workspace?.rootDir ?? paths.workspaces),
    (kind, name, data) => {
      const current = source();
      if (current.platform === "dingtalk") {
        if (!dingtalk) throw new Error("钉钉未启用");
        return dingtalk.sendAttachment({ id: current.chatId, kind: current.chatType === "p2p" ? "dm" : "group" }, kind, name, data);
      }
      if (current.platform === "wecom") {
        if (!wecomGateway) throw new Error("企微未启用");
        return wecomGateway.replyAttachment(current.messageId, kind, name, data);
      }
      if (!config.feishu.enabled) throw new Error("飞书未启用");
      return feishu.replyAttachment(current.messageId, kind, name, data, current.scope.startsWith("topic:"));
    },
  ),
);
const selections = new SelectionRequests();
const tools: typeof baseTools = (current) => {
  const builtIn = baseTools(current);
  if (current().channelPlatform === "dingtalk" && dingtalk) {
    const source = () => current().source;
    builtIn.push(
      createDingtalkDirectoryTool(dingtalk),
      createDingtalkSheetsTool(dingtalk, source),
      createDingtalkAiTableTool(dingtalk, source),
    );
    if (current().allowScheduling === false) return builtIn;
    builtIn.push(createDingtalkImTool(dingtalk, () => current().source));
    if (!config.dingtalk.cardsEnabled) return builtIn;
  }
  if (current().allowScheduling === false) return builtIn;
  return [...builtIn, createSelectionTool(selections, current, (source, card) => {
    if (source.platform === "dingtalk") {
      if (!dingtalk) throw new Error("钉钉未启用");
      return dingtalk.publishSelection({ id: source.chatId, kind: source.chatType === "p2p" ? "dm" : "group" }, card);
    }
    if (source.platform === "wecom") {
      if (!wecomGateway) throw new Error("企微未启用");
      return wecomGateway.publishSelection(source.chatId, card);
    }
    return feishu.publishSelection(source.messageId, card, source.scope.startsWith("topic:"));
  })];
};
const agent = config.pi.enabled
  ? new PiAgent(
    config.pi,
    paths,
    config.skillsDir,
    conversations,
    tools,
    conversationInstructions(config.agentName),
    config.workspace,
  )
  : new DisabledAgent(config.agentName);
const botOpenId = await feishu.resolveBotOpenId();

// 飞书通道
let feishuService: MessageService | undefined;
if (config.feishu.enabled) {
  feishuService = new MessageService(agent, feishu, {
    memory, conversations, scheduled: scheduledStore, events,
  }, config.agentName, "", (scope) => selections.isWaiting("feishu", scope));
}

// 企微通道
let wecomService: MessageService | undefined;
if (wecomGateway) {
  wecomService = new MessageService(agent, wecomGateway, {
    memory, conversations, scheduled: scheduledStore, events,
  }, config.agentName, config.wecom.botId, (scope) => selections.isWaiting("wecom", scope));
}

const dingtalkService = dingtalk ? new MessageService(agent, dingtalk, {
  memory, conversations, scheduled: scheduledStore, events,
}, config.agentName, dingtalk.robotCode, (scope) => selections.isWaiting("dingtalk", scope)) : undefined;

const scheduler = new ScheduledTaskScheduler(
  scheduledStore,
  scheduledJobs,
  new ScheduledTaskRunner(scheduledStore, agent, (() => {
    const publishers = new Map<ChannelPlatform, ScheduledPublisher>();
    publishers.set("feishu", feishu);
    if (wecomGateway) publishers.set("wecom", wecomGateway);
    if (dingtalk) publishers.set("dingtalk", dingtalk);
    return publishers;
  })()),
);

const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
};

const server = createServer(async (request, response) => {
  try {
    if (request.method === "GET" && request.url === "/health") return json(response, 200, { status: "ok" });
    if (request.method === "GET" && request.url === "/ready") {
      return json(response, 200, {
        status: "ready",
        piEnabled: config.pi.enabled,
        feishuEnabled: config.feishu.enabled,
        wecomEnabled: config.wecom.enabled,
        wecomConnected: wecomGateway?.isConnected ?? false,
        wecomAuthenticated: wecomGateway?.isAuthenticated ?? false,
        dingtalkEnabled: config.dingtalk.enabled,
        dingtalkConnected: dingtalk?.isConnected ?? false,
        schedulerEnabled: config.pi.enabled && hasChannel,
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
  // 飞书会话启动
  if (config.feishu.enabled && feishuService) {
    feishu.start({
      onSelection: (userId, token) => selections.select({ platform: "feishu", userId, token }),
      onBotAdded: async (raw) => feishuService!.handleBotAdded(normalizeBotAddedEvent(raw)),
      onMessage: async (raw) => feishuService!.handle(normalizeFeishuEvent(raw, botOpenId)),
    });
  }
  // 企微会话启动
  if (config.wecom.enabled && wecomGateway && wecomService) {
    wecomGateway.start({
      onSelection: (userId, token) => selections.select({ platform: "wecom", userId, token }),
      onMessage: async (message, _frameHeaders) => {
        console.info("wecom_message_received", {
          messageId: message.messageId, chatId: message.chatId, senderUserId: message.senderOpenId,
        });
        await wecomService!.handle(message);
      },
      onEnterChat: async (chatid, fromUserid, _frameHeaders) => {
        await wecomService!.handleWecomEnterChat(chatid, fromUserid);
      },
    });
  }
  if (dingtalk && dingtalkService) dingtalk.start(
    (message) => dingtalkService.handle(message),
    (userId, token) => selections.select({ platform: "dingtalk", userId, token }),
  );
  if (config.pi.enabled && hasChannel) scheduler.start();
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    scheduler.stop();
    wecomGateway?.stop();
    dingtalk?.stop();
    server.close(() => void database.end().finally(() => process.exit(0)));
  });
}