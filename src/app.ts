import { createServer, type ServerResponse } from "node:http";
import { DisabledAgent, PiAgent } from "./agent.js";
import { loadConfig } from "./config.js";
import { FeishuGateway, normalizeBotAddedEvent, normalizeFeishuEvent } from "./feishu.js";
import { MessageService } from "./service.js";
import { initDataPaths } from "./storage.js";

const config = loadConfig();
const paths = await initDataPaths(config.dataDir);
const agent = config.pi.enabled ? new PiAgent(config.pi, paths, config.skillsDir) : new DisabledAgent();
const feishu = new FeishuGateway(config.feishu);
const botOpenId = await feishu.resolveBotOpenId();
const service = new MessageService(paths, agent, feishu);

const json = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
};

const server = createServer(async (request, response) => {
  try {
    if (request.method === "GET" && request.url === "/health") return json(response, 200, { status: "ok" });
    if (request.method === "GET" && request.url === "/ready") {
      return json(response, 200, { status: "ready", piEnabled: config.pi.enabled, feishuEnabled: config.feishu.enabled });
    }
    return json(response, 404, { error: "not_found" });
  } catch (error) {
    console.error("request failed", error);
    return json(response, 400, { error: error instanceof Error ? error.message : "bad_request" });
  }
});

server.listen(config.port, config.host, () => {
  console.info(`xiaoben-runtime listening on ${config.host}:${config.port}`, { dataDir: config.dataDir });
  feishu.start({
    onBotAdded: async (raw) => service.handleBotAdded(normalizeBotAddedEvent(raw)),
    onMessage: async (raw) => service.handle(normalizeFeishuEvent(raw, botOpenId)),
  });
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
