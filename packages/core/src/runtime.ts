/** 启动入口负责装配依赖、按配置启停渠道并管理 HTTP 服务生命周期。 */
import { describeBotSettings, parseBotSettings, settingsFor } from "./admin/bot-settings.js";
import { testBot } from "./admin/connection-test.js";
import { initWorkspace, WorkspaceAccess } from "./workspace.js";
import { join } from "node:path";
import { createStop } from "./shutdown.js";
import { createAdminHandler } from "./admin/http.js";
import { AdminStore } from "./admin/store.js";
import { accessFor } from "./admin/policy.js";
import { DingtalkGateway } from "./channels/dingtalk/client.js";
import { botScopeKind, channels, type ChannelPlatform, type AccessSource } from "./channels/channel.js";
import { ChannelLifecycle } from "./channels/lifecycle.js";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { PiAgent } from "./agent/pi.js";
import { TaskCenter } from "./admin/task-center.js";
import { Notifications } from "./admin/notifications.js";
import { SessionCenter } from "./admin/session-center.js";
import { Studio } from "./admin/studio.js";
import { Models } from "./admin/models.js";
import { WebChat } from "./admin/web-chat.js";
import { WorkspaceBrowser } from "./admin/files.js";
import { ConfigError } from "./config.js";
import { DisabledAgent, type AgentRuntime } from "./agent/runtime.js";
import { ConfigService } from "./config-service.js";
import type { EnvConfig } from "./config.js";
import { validateWorkspace } from "./admin/service-settings.js";
import { openDatabase } from "../../database/src/index.js";
import { PostgresConversationStore } from "./conversation/repository.js";
import { FeishuGateway } from "./channels/feishu/client.js";
import { conversationInstructions } from "./conversation/instructions.js";
import { createToolFactory } from "./tools/index.js";
import { MemoryStore } from "./memory/store.js";
import { MessageService } from "./conversation/service.js";
import { ScheduledTaskRunner, ScheduledTaskScheduler } from "./scheduled/scheduler.js";
import { ScheduledJobService } from "./scheduled/service.js";
import { PostgresScheduledStore } from "./scheduled/store.js";
import { SelectionRequests } from "./interaction/selection.js";
import { initDataPaths, sameSettings } from "./storage.js";
import { PostgresEventClaimStore } from "./conversation/claims.js";
import { WecomGateway } from "./channels/wecom/client.js";

export interface RuntimeOptions {
  token?: string;
  onAccessRequest?: () => void;
  onNotification?: (id:string,title:string)=>void;
}

export async function startRuntime(env: EnvConfig, options: RuntimeOptions = {}) {
  const database = await openDatabase(env);
  try {
    return await assemble(env, database, options);
  } catch (error) {
    await database.end();
    throw error;
  }
}

async function assemble(env: EnvConfig, database: Awaited<ReturnType<typeof openDatabase>>, options: RuntimeOptions) {
  const settings = await ConfigService.load(database, env);
  const { config, services } = settings;
  if (config.workspace) await validateWorkspace(config.workspace);
  const paths = await initDataPaths(env.dataDir);
  const rootDir = await initWorkspace(paths, config.workspace?.rootDir);
  const workspaceAccess = await WorkspaceAccess.open(rootDir, config.workspaceMode ?? "workspace", paths.root);

  const workspace = { rootDir, skillsDir: config.workspace?.skillsDir ?? join(rootDir, "skills") };
  const adminStore = new AdminStore(database);

  /** 运行时开关只有在机器人凭据完整时才生效。 */
  function configured(channel: ChannelPlatform): boolean {
    const { id, secret } = settingsFor(config, channel);
    return Boolean(id && secret);
  }

  /** 凭据与渠道开关都满足时才能建连。 */
  const enabled = (channel: ChannelPlatform, ready = configured(channel)) => ready &&
    config[channel].enabled;
  /** 先判断渠道是否可用，再按来源检查访问策略。 */
  const access = (source: AccessSource) =>
    enabled(source.platform) && accessFor(settings.snapshot().settings, source);
  const connections = new ChannelLifecycle<{
    feishu: FeishuGateway;
    wecom: WecomGateway;
    dingtalk: DingtalkGateway;
  }>((channel) => console.error("渠道连接启动或关闭失败", { channel }));

  const conversations = new PostgresConversationStore(database);
  const scheduledStore = new PostgresScheduledStore(database);
  const events = new PostgresEventClaimStore(database);
  const scheduledJobs = new ScheduledJobService(scheduledStore);
  const studioRoot = join(paths.root, "studio");
  const notices = new Notifications(join(studioRoot,"notifications.json"),options.onNotification);
  await notices.load();
  workspaceAccess.onRequest = id => {
    notices.approval(id,"目录访问");
    options.onAccessRequest?.();
  };
  const reporting = new Set<Promise<void>>();
  const recordActivity: AdminStore["record"] = event => {
    adminStore.record(event);
    if (event.kind !== "scheduled" || !event.reference) return;
    const threadId = event.channel === "web" ? event.scope?.slice(4) : undefined;
    const completed = event.status === "completed";
    const work = scheduledStore.readRun(event.reference).then(run => {
      notices.publish({kind:"scheduled",state:completed?"completed":"failed", threadId, jobId:run?.jobId,
        title:completed?"定时任务已完成":"定时任务执行失败"});
    }).catch(()=>console.warn("定时通知读取失败"));
    reporting.add(work);
    void work.finally(()=>reporting.delete(work));
  };
  const readOnly = workspaceAccess.mode === "readonly";
  const personal = new MemoryStore(join(studioRoot,"memory"), join(studioRoot,"MEMORY.md"),readOnly);
  const memory = new MemoryStore(paths.memory, paths.longTermMemory, readOnly,personal);
  const selections = new SelectionRequests();

  /** 每次发送重新获取当前连接，避免配置切换后使用旧机器人。 */
  function currentGateway(channel: ChannelPlatform) {
    const gateway = connections.get(channel);
    if (!gateway || !enabled(channel)) throw new Error("当前渠道未启用");
    return gateway;
  }

  const tools = createToolFactory({
    memory, jobs: scheduledJobs, selections, gateway: currentGateway, readOnly: workspaceAccess.mode === "readonly",
  });
  const web = new WebChat(join(studioRoot,"threads"),conversations,recordActivity,notices);
  const tasks = new TaskCenter(scheduledStore, scheduledJobs, web, recordActivity);
  const sessions = new SessionCenter(database,paths.sessions,web);
  const models = new Models(database,config,async model => {
    await services.save("model",{...model,revision:services.describeSections(config).model.revision},config);
    refreshModel();
  });
  const studio: Studio = new Studio(studioRoot,web,models,memory,new WorkspaceBrowser(rootDir,readOnly),
    () => services.describe(config,workspace).skills.items, id => {
      if (!id && !config.pi.enabled) throw new ConfigError("请先配置模型");
      return id ? createAgent(models.get(id)) : agent;
    }, tasks, notices, sessions, workspaceAccess);
  await studio.load();
  function createAgent(model: typeof config.pi) {
    return new PiAgent(model,paths,config.skillsDir,conversations,tools,
      channel => conversationInstructions(config.agentName,services.assistantInstructions,channel),
      workspace, workspaceAccess,studio.extensions);
  }
  let primary = config.pi.enabled ? createAgent(config.pi) : undefined;
  function refreshModel() {
    config.pi = services.load(env).pi;
    primary = config.pi.enabled ? createAgent(config.pi) : undefined;
    reconcileChannels();
  }
  const agent: AgentRuntime = {
    trySteer: request => primary?.trySteer(request),
    appendExternalContext: async entry => { await primary?.appendExternalContext(entry); },
    async run(request) {
      if (!primary) return new DisabledAgent(config.agentName).run();
      let started = false;
      const backup = models.fallback && models.get(models.fallback);
      try {
        return await primary.run({...request,onEvent(event) { started=true; request.onEvent?.(event); }});
      } catch (error) {
        if (started || !backup || request.signal?.aborted || request.isCurrent?.() === false || request.attachments?.length) throw error;
        return createAgent(backup).run(request);
      }
    },
  };

  /** 飞书沿用原有会话标识，企微和钉钉的任务还必须属于当前机器人。 */
  function matchesTarget(channel: ChannelPlatform, chatId: string, scope: string) {
    const gateway = connections.get(channel);
    return !!gateway && (gateway.platform === "feishu" ||
      !!botScopeKind(gateway.platform, gateway.botId, chatId, scope));
  }

  /** 定时任务使用投递时的连接，不保留创建任务时的机器人实例。 */
  const scheduler = new ScheduledTaskScheduler(
    scheduledStore,
    new ScheduledTaskRunner(scheduledStore, agent,
      (target, message) => target.channel === "web" ? web.deliver(target.chatId,message.text) : currentGateway(target.channel).sendScheduled(target, message),
      (source) => source.platform === "web" ? web.exists(source.chatId,source.scope) : access({...source,platform:source.platform}) && matchesTarget(source.platform, source.chatId, source.scope), recordActivity),
    1_000, (target) => target.channel === "web" ? web.exists(target.chatId,target.scope) : enabled(target.channel) && matchesTarget(target.channel, target.chatId, target.scope),
  );

  tasks.scheduler = scheduler;
  let stopping = false;
  const pending = new Set<Promise<void>>();

  /** 关停时拒绝新事件，已接收的消息和欢迎语保留连接直到处理结束。 */
  async function handleIncoming(action: () => Promise<void>) {
    if (stopping) return;
    const task = action();
    pending.add(task);
    try { await task; }
    finally { pending.delete(task); }
  }

  /** 三个渠道共用消息入口，旧连接上的回调不能消费新连接的事件。 */
  function startChannel(gateway: FeishuGateway | DingtalkGateway | WecomGateway, current: () => boolean) {
    const { platform } = gateway;
    const service = new MessageService(agent, gateway, {
      memory, conversations, scheduled: scheduledStore, events, access, isCurrent: current,
      recordActivity, transcription: config.transcription,
    }, config.agentName, selections);
    return gateway.start({
      onMessage: async (message) => { if (current()) await handleIncoming(() => service.handle(message)); },
      onWelcome: async (event) => { if (current()) await handleIncoming(() => service.handleWelcome(event)); },
      onSelection: (userId, token) => current() ? selections.select({ platform, userId, token }) : "unavailable",
    }, current);
  }

  /** 统一获取最新连接状态，关闭的渠道始终显示为空闲。 */
  function channelStatus(id: ChannelPlatform) {
    const ready = configured(id);
    const active = enabled(id, ready);
    const gateway = connections.get(id);
    const state = !active ? "idle" : !gateway ? "failed" : gateway.platform === "feishu"
      ? gateway.connectionState : gateway.isConnected ? "connected" : "connecting";
    return { id, configured: ready, enabled: active, state,
      cards: id === "dingtalk" ? config.dingtalk.cardsEnabled : undefined };
  }

  /** 关闭旧连接时同步取消等待中的卡片，避免回调落到新机器人。 */
  function disableChannel(channel: ChannelPlatform) {
    connections.disable(channel);
    selections.cancelChannel(channel);
  }

  /** 按需创建连接，各实例保存创建时的凭据快照。 */
  const gatewayFactories = {
    feishu: () => new FeishuGateway({ ...config.feishu, enabled: true }, config.agentName),
    wecom: () => new WecomGateway({ ...config.wecom, enabled: true }),
    dingtalk: () => new DingtalkGateway({ ...config.dingtalk, enabled: true }),
  };

  /** 根据管理后台的最新开关增量调整连接和调度器。 */
  function reconcileChannels(): void {
    if (stopping) return;

    for (const channel of channels) {
      if (!enabled(channel)) {
        disableChannel(channel);
        continue;
      }

      connections.enable(channel, gatewayFactories[channel], startChannel);
    }
    if (config.pi.enabled) scheduler.start();
    else void scheduler.stop();
  }

  /** 向健康检查调用方返回 JSON。 */
  const json = (response: ServerResponse, status: number, body: unknown): void => {
    response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    response.end(JSON.stringify(body));
  };

  const admin = createAdminHandler({
    workspaceAccess,
    testBot: (channel, input) => testBot(channel, input, config, connections.get("wecom")?.isConnected ?? false),
    studio,
    get chat() {
      const current = primary;
      const runner: import("./agent/debug.js").ChatRunner | undefined = current ?
        (input,signal,send) => current.debugChat(input,signal,send,memory) : undefined;
      return runner;
    },
    canEnable: configured,
    botSettings: {
      describe: (channel) => describeBotSettings(config, channel, settings.version(channel)),
      /** 凭据变化时先关闭旧连接，避免旧回调继续使用新配置。 */
      async save(channel, input) {
        const next = parseBotSettings(channel, input, settingsFor(config, channel));
        const changed = !sameSettings(settingsFor(config, channel), next);
        await settings.saveBot(channel, next, input.revision);
        if (changed) disableChannel(channel);
        reconcileChannels();
        return describeBotSettings(config, channel, settings.version(channel));
      },
    },
    serviceSettings: {
      describe: (includeSkills) => includeSkills ? services.describe(config, workspace) : services.describeSections(config),
      async save(section,input) {
        await services.save(section,input,config);
        if (section === "model") refreshModel();
        if (section === "assistant") config.agentName = services.load(env).agentName;
      },
      testTranscription: input => services.testTranscription(input),
      testModel: (input) => services.testModel(input, config),
    },
    store: {
      savePolicy: settings.savePolicy.bind(settings), record: recordActivity,
      activity: adminStore.activity.bind(adminStore), jobRuns: adminStore.jobRuns.bind(adminStore),
    },
    jobs: scheduledStore,
    service: scheduledJobs,
    snapshot: () => settings.snapshot(),
    apply: reconcileChannels,
    runtime: () => ({
      agentName: config.agentName,
      channels: channels.map(channelStatus),
      model: { enabled: config.pi.enabled, provider: config.pi.provider, modelId: config.pi.modelId, thinking: config.pi.thinkingLevel, vision: config.pi.vision },
      scheduler: scheduler.isRunning,
    }),
  });

  const server = createServer(async (request, response) => {
    try {
      const token = request.headers["x-dofinch-token"] ?? request.headers["x-larkmesh-token"];
      if (options.token && token !== options.token) {
        return json(response, 403, { error: "仅允许桌面客户端访问" });
      }
      if (await admin(request, response)) return;
      if (request.method === "GET" && request.url === "/health") return json(response, 200, { status: "ok" });
      if (request.method === "GET" && request.url === "/ready") {
        const wecom = channelStatus("wecom");
        const dingtalk = channelStatus("dingtalk");
        return json(response, 200, {
          status: "ready",
          piEnabled: config.pi.enabled,
          feishuEnabled: enabled("feishu"),
          wecomEnabled: wecom.enabled,
          wecomConnected: wecom.state === "connected",
          wecomAuthenticated: connections.get("wecom")?.isAuthenticated ?? false,
          dingtalkEnabled: dingtalk.enabled,
          dingtalkConnected: dingtalk.state === "connected",
          schedulerEnabled: scheduler.isRunning,
        });
      }
      return json(response, 404, { error: "not_found" });
    } catch (error) {
      console.error("request failed", error);
      return json(response, 400, { error: error instanceof Error ? error.message : "bad_request" });
    }
  });

  server.listen(config.port, config.host);
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("无法获取 HTTP 端口");
  reconcileChannels();

  /** 停止接收消息与领取任务，解除卡片等待，最后释放渠道连接。 */
  async function stopRuntime() {
    stopping = true;
    selections.close();
    await studio.stop();
    workspaceAccess.cancelPending();
    await Promise.allSettled([scheduler.stop(), ...pending]);
    await Promise.allSettled(reporting);
    await notices.flush();
    for (const channel of channels) connections.disable(channel);
  }

  return { port: address.port, workspace: rootDir, stop: createStop(server, stopRuntime, () => database.end()) };
}
