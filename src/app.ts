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
import { createToolFactory } from "./tools/index.js";
import { MemoryStore } from "./memory/store.js";
import { MessageService } from "./conversation/service.js";
import { ScheduledTaskRunner, ScheduledTaskScheduler } from "./scheduled/scheduler.js";
import { ScheduledJobService } from "./scheduled/service.js";
import { PostgresScheduledStore } from "./scheduled/store.js";
import { initDataPaths } from "./storage.js";
import { PostgresEventClaimStore } from "./conversation/claims.js";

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
const memory = new MemoryStore(paths.memory, paths.longTermMemory);
const tools = createToolFactory(memory, scheduledJobs, config.feishu.enabled
  ? createFeishuTools(feishu, config.workspace?.rootDir ?? paths.workspaces)
  : []);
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
const service = new MessageService(agent, feishu, {
  memory,
  conversations,
  scheduled: scheduledStore,
  events,
}, config.agentName);
const scheduler = new ScheduledTaskScheduler(
  scheduledStore,
  scheduledJobs,
  new ScheduledTaskRunner(scheduledStore, agent, feishu),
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
        schedulerEnabled: config.pi.enabled && config.feishu.enabled,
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
  feishu.start({
    onBotAdded: async (raw) => service.handleBotAdded(normalizeBotAddedEvent(raw)),
    onMessage: async (raw) => service.handle(normalizeFeishuEvent(raw, botOpenId)),
  });
  if (config.pi.enabled && config.feishu.enabled) scheduler.start();
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    scheduler.stop();
    server.close(() => void database.end().finally(() => process.exit(0)));
  });
}
