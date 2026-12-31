/** 提供本机管理页面及其接口，集中处理来源校验、请求解析与错误响应。 */
import type { ChatRunner } from "../agent/debug.js";
import { parseChat, streamChat } from "./chat.js";
import { serviceSections, type ServiceSection } from "./service-settings.js";
import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { ScheduledConflictError, type ScheduledJobService } from "../scheduled/service.js";
import type { ScheduledRepository } from "../scheduled/store.js";
import type { AdminStore, PolicySnapshot } from "./store.js";
import { ConfigConflict, ConfigError } from "../config.js";
import { channels, type ChannelPlatform } from "../channels/channel.js";
import { validatePolicy } from "./policy.js";

interface Dependencies {
  workspaceAccess?: import("../workspace.js").WorkspaceAccess;
  testBot?: (channel: ChannelPlatform, input: Record<string, unknown>) => Promise<unknown>;
  studio?: import("./studio.js").Studio;
  chat?: ChatRunner;
  canEnable?: (channel: ChannelPlatform) => boolean;
  botSettings?: {
    describe(channel: ChannelPlatform): unknown;
    save(channel: ChannelPlatform, input: Record<string, unknown>): Promise<unknown>;
  };
  serviceSettings?: {
    describe(includeSkills: boolean): unknown;
    save(section: ServiceSection, input: unknown): Promise<void>;
    testTranscription?(input: unknown): Promise<unknown>;
    testModel(input: unknown): Promise<unknown>;
  };
  store: Pick<AdminStore, "record" | "activity" | "jobRuns"> & {
    savePolicy(settings: PolicySnapshot["settings"], revision: number): Promise<PolicySnapshot | undefined>;
  };
  jobs: Pick<ScheduledRepository, "listJobs" | "readJob">;
  service: Pick<ScheduledJobService, "mutateAsAdmin">;
  snapshot(): PolicySnapshot;
  apply(snapshot: PolicySnapshot): void;
  runtime(): unknown;
}

const headers = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
};

/** 为后台 JSON 响应设置统一的缓存和内容安全策略。 */
function json(response: ServerResponse, code: number, body: unknown) {
  response.writeHead(code, { ...headers, "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

const assets = new Map([
  ["/admin/dofinch.svg", ["dofinch.svg", "image/svg+xml"]],
  ["/admin/pines.svg", ["pines.svg", "image/svg+xml"]],
  ["/admin/home.css", ["home.css", "text/css"]],
  ["/admin/tasks.js", ["tasks.js", "text/javascript"]],
  ["/admin/tasks.css", ["tasks.css", "text/css"]],
  ["/admin/market.css", ["market.css", "text/css"]],
  ["/admin/center.js", ["center.js", "text/javascript"]],
  ["/admin/center.css", ["center.css", "text/css"]],
  ["/admin/studio.js", ["studio.js", "text/javascript"]],
  ["/admin/studio.css", ["studio.css", "text/css"]],
  ["/admin/platform/desktop.js", ["platform/desktop.js", "text/javascript"]],
  ["/admin/feishu.ico", ["feishu.ico", "image/x-icon"]],
  ["/admin/wecom.ico", ["wecom.ico", "image/x-icon"]],
  ["/admin/dingtalk.ico", ["dingtalk.ico", "image/x-icon"]],
  ["/admin", ["index.html", "text/html"]],
  ["/admin/", ["index.html", "text/html"]],
  ["/admin/chat.js", ["chat.js", "text/javascript"]],
  ["/admin/chat.css", ["chat.css", "text/css"]],
  ["/admin/console.css", ["console.css", "text/css"]],
  ["/admin/console.js", ["console.js", "text/javascript"]],
]);
/** 识别 IPv4、IPv6 及映射后的本机回环地址。 */
const localAddress = (value?: string) => value === "::1" || value === "127.0.0.1" || value === "::ffff:127.0.0.1";

/** 无登录的后台只接受本机、回环 Host 及同源请求。 */
export function isLocalAdminRequest(request: Pick<IncomingMessage, "headers" | "socket">): boolean {
  if (!localAddress(request.socket.remoteAddress)) return false;
  const { host, origin, forwarded } = request.headers;
  if (!host || !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i.test(host)) return false;
  if (forwarded !== undefined || Object.keys(request.headers).some((key) => key.startsWith("x-forwarded-"))) return false;
  const site = request.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") return false;
  return origin === undefined || origin === `http://${host.toLowerCase()}`;
}

/** 携带可安全返回给页面的 HTTP 状态和错误说明。 */
class RequestError extends Error {
  /** 向管理员返回明确的 HTTP 状态和可公开的错误信息。 */
  constructor(readonly status: number, message: string) { super(message); }
}

/** 限制请求体大小并解析 JSON 参数。 */
async function readBody(request: IncomingMessage, limit = 256_000) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw new RequestError(415, "请求需要使用 JSON");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.from(chunk);
    size += buffer.length;
    if (size > limit) {
      request.resume();
      throw new RequestError(413, "请求内容超出大小限制");
    }
    chunks.push(buffer);
  }
  let body: unknown;
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new RequestError(400, "JSON 无效"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new RequestError(400, "请求格式无效");
  return body as Record<string, unknown>;
}

/** 将后台路由绑定到注入的配置和任务服务。 */
export function createAdminHandler(deps: Dependencies) {
  return async (request: IncomingMessage, response: ServerResponse): Promise<boolean> => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (path !== "/admin" && !path.startsWith("/admin/")) return false;
    if (!isLocalAdminRequest(request)) {
      json(response, 403, { error: "管理后台只允许从本机浏览器直接访问" });
      return true;
    }
    const asset = assets.get(path);
    if (asset && request.method === "GET") {
      const [name, type] = asset as [string, string];
      const data = await readFile(new URL(`../../../../apps/web/src/${name}`, import.meta.url));
      response.writeHead(200, { ...headers, "content-type": type.startsWith("image/") ? type : `${type}; charset=utf-8` });
      response.end(data);
      return true;
    }
    if (!path.startsWith("/admin/api/")) {
      json(response, 404, { error: "页面不存在" });
      return true;
    }
    try {
      const method = request.method;
      const botChannel = channels.find((channel) => path === `/admin/api/channels/${channel}/credentials`);
      const section = serviceSections.find((part) => path === `/admin/api/services/${part}`);
      const testChannel = channels.find(channel => path === `/admin/api/channels/${channel}/test`);
      if (deps.studio && method === "POST" && path.startsWith("/admin/api/studio/")) {
        const route = path.slice("/admin/api/studio/".length);
        const body = await readBody(request, 15_000_000);
        if (route === "send" || route === "start") {
          let input;
          try { input = parseChat({ prompt:body.prompt, history:[], ...(body.file ? {file:body.file} : {}) }); }
          catch { throw new RequestError(400, "消息或附件格式无效"); }
          if(route==="start") json(response,202,await deps.studio.launch(body,input));
          else await streamChat(response,input,deps.studio.runner(body),headers,true);
        } else {
          const result = await deps.studio.request(route,body);
          if (["approve","server","skill","model","upload","thread"].includes(route) || (route === "memory" && body.action)) {
            const operation = route === "approve" ? (body.ok === true ? "mcp_approved" : "mcp_denied") : "studio_" + route;
            deps.store.record({ kind:"admin", operation, status:"completed" });
          }
          json(response,200,result ?? {});
        }
      } else if (testChannel && deps.testBot && method === "POST") {
        json(response, 200, await deps.testBot(testChannel, await readBody(request)));
      } else if (path === "/admin/api/services/transcription/test" && deps.serviceSettings?.testTranscription && method === "POST") {
        json(response, 200, await deps.serviceSettings.testTranscription(await readBody(request)));
      } else if (path === "/admin/api/workspace/access" && deps.workspaceAccess && method === "GET") {
        json(response, 200, deps.workspaceAccess.snapshot());
      } else if (path === "/admin/api/workspace/access" && deps.workspaceAccess && method === "POST") {
        const result = await deps.workspaceAccess.update(await readBody(request));
        deps.store.record({ kind: "admin", operation: "workspace_permission", status: "completed" });
        json(response, 200, result);
      } else if (path === "/admin/api/chat" && method === "POST") {
        if (!deps.chat) throw new RequestError(409, "请先启用模型");
        const body = await readBody(request, 10_000_000);
        let input;
        try { input = parseChat(body); }
        catch (error) { throw new RequestError(400, (error as Error).message); }
        await streamChat(response, input, deps.chat, headers);
      } else if (path === "/admin/api/services" && deps.serviceSettings && method === "GET") {
        json(response, 200, deps.serviceSettings.describe(url.searchParams.get("skills") !== "0"));
      } else if (path === "/admin/api/services/model/test" && deps.serviceSettings && method === "POST") {
        const result = await deps.serviceSettings.testModel(await readBody(request));
        json(response, 200, result);
      } else if (section && deps.serviceSettings && method === "PUT") {
        await deps.serviceSettings.save(section, await readBody(request));
        deps.store.record({ kind: "admin", operation: `service_${section}_saved`, status: "completed" });
        json(response, 200, deps.serviceSettings.describe(url.searchParams.get("skills") !== "0"));
      } else if (botChannel && deps.botSettings && method === "GET") {
        json(response, 200, deps.botSettings.describe(botChannel));
      } else if (botChannel && deps.botSettings && method === "PUT") {
        const result = await deps.botSettings.save(botChannel, await readBody(request));
        deps.store.record({ kind: "admin", channel: botChannel, operation: "bot_config_saved", status: "completed" });
        json(response, 200, result);
      } else if (path === "/admin/api/runtime" && method === "GET") {
        json(response, 200, deps.runtime());
      } else if (path === "/admin/api/policy" && method === "GET") {
        json(response, 200, deps.snapshot());
      } else if (path === "/admin/api/policy" && method === "PUT") {
        const body = await readBody(request);
        if (typeof body.revision !== "number" || !Number.isInteger(body.revision) || body.revision < 0) {
          throw new RequestError(400, "缺少有效的配置版本");
        }
        let settings;
        try { settings = validatePolicy(body.settings); }
        catch (error) { throw new RequestError(400, (error as Error).message); }
        for (const channel of channels) {
          if (settings[channel].enabled && deps.canEnable?.(channel) === false &&
              deps.snapshot().settings[channel].enabled !== true) {
            throw new RequestError(400, "请先配置该渠道的机器人凭据");
          }
        }
        const saved = await deps.store.savePolicy(settings, body.revision);
        if (!saved) throw new RequestError(409, "配置已经被更新，请刷新后重试");
        deps.apply(saved);
        deps.store.record({ kind: "admin", operation: "policy_saved", status: "completed", reference: String(saved.revision) });
        json(response, 200, saved);
      } else if (path === "/admin/api/jobs" && method === "GET") {
        const jobs = (await deps.jobs.listJobs()).sort((left, right) =>
          Number(right.enabled) - Number(left.enabled) || left.nextRunAt.localeCompare(right.nextRunAt));
        json(response, 200, jobs);
      } else if (path === "/admin/api/activity" && method === "GET") {
        const channel = url.searchParams.get("channel");
        const kind = url.searchParams.get("kind");
        const status = url.searchParams.get("status");
        const search = url.searchParams.get("search");
        if ((channel && channel !== "web" && !channels.some((value) => value === channel)) ||
          (kind && !["message", "tool", "scheduled", "admin"].includes(kind)) ||
          (status && !["completed", "failed", "denied"].includes(status)) ||
          (search && search.length > 256)) throw new RequestError(400, "筛选条件无效");
        json(response, 200, await deps.store.activity(channel || null, kind || null, status || null, search || null));
      } else {
        const matched = /^\/admin\/api\/jobs\/([0-9a-f-]{36})\/(runs|action)$/.exec(path);
        if (!matched) throw new RequestError(404, "接口不存在");
        const [, id, operation] = matched;
        if (!id || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new RequestError(404, "任务不存在");
        if (method === "GET" && operation === "runs") {
          json(response, 200, await deps.store.jobRuns(id));
        } else if (method === "POST" && operation === "action") {
          const { action } = await readBody(request);
          if (action !== "pause" && action !== "resume" && action !== "run_now") throw new RequestError(400, "任务操作无效");
          const job = await deps.jobs.readJob(id);
          if (!job) throw new RequestError(404, "任务不存在");
          const changed = deps.studio && job.delivery.channel === "web" ? await deps.studio.tasks.action(job,action) : await deps.service.mutateAsAdmin(action, job);
          deps.store.record({ kind: "admin", channel: job.delivery.channel, scope: job.delivery.scope, reference: job.id, operation: action, status: "completed" });
          json(response, 200, changed);
        } else throw new RequestError(405, "接口不支持该方法");
      }
    } catch (error) {
      if (error instanceof RequestError) json(response, error.status, { error: error.message });
      else if (error instanceof ConfigError) json(response, 400, { error: error.message });
      else if (error instanceof ConfigConflict || error instanceof ScheduledConflictError) json(response, 409, { error: error.message });
      else {
        console.error("管理后台操作失败", error instanceof Error ? error.name : "unknown");
        json(response, 500, { error: "操作失败，请检查服务日志与数据库配置" });
      }
    }
    return true;
  };
}
