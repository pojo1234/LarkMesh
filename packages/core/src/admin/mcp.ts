import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "../tools/tool.js";
import type { AgentTurnRequest } from "../agent/runtime.js";
import { ConfigError } from "../config.js";
import { stableId } from "../storage.js";

const spec = z
  .object({
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).optional(),
    url: z.url({ protocol: /^https?$/ }).optional(),
    headers: z.record(z.string(), z.string()).optional(),
  })
  .refine((s) => !!s.url !== !!s.command);
type Spec = z.infer<typeof spec>;
type RemoteTool = { name: string; description?: string; inputSchema: object };
export interface ServerConfig {
  name: string;
  config: Spec;
  tools: RemoteTool[];
  allowed: string[];
  ask: boolean;
}

async function connect<T>(config: Spec, action: (client: Client) => Promise<T>, signal?: AbortSignal) {
  const client = new Client({ name: "larkmesh", version: "1" });
  const transport = config.url
    ? new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { headers: config.headers, redirect: "error" },
      })
    : new StdioClientTransport({ command: config.command!, args: config.args, env: config.env, stderr: "ignore" });
  const stop = () => {
    void client.close().catch(() => {});
  };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    await client.connect(transport, { timeout: 12000, signal });
    return await action(client);
  } catch {
    throw new ConfigError("MCP 连接或执行失败，请检查服务配置");
  } finally {
    signal?.removeEventListener("abort", stop);
    await client.close().catch(() => {});
  }
}

export async function testServer(name: string, input: unknown): Promise<ServerConfig> {
  const parsed = spec.safeParse(input);
  if (!parsed.success || !/^[\w.-]{1,40}$/.test(name)) throw new ConfigError("请检查 MCP 名称和连接参数");
  const tools = await connect(
    parsed.data,
    async (client) => {
      const result: RemoteTool[] = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools({ cursor }, { timeout: 12000 });
        for (const { name, description, inputSchema } of page.tools) result.push({ name, description, inputSchema });
        cursor = page.nextCursor;
      } while (cursor && result.length < 100);
      return result.slice(0, 100);
    },
    AbortSignal.timeout(20000),
  );
  return { name, config: parsed.data, tools, allowed: [], ask: true };
}

export class McpBridge {
  onRequest?: (id: string) => void;
  private pending = new Map<string, { name: string; origin: string; arguments: string; finish(ok: boolean): void }>();
  constructor(private servers: () => ServerConfig[]) {}
  requests() {
    return Array.from(this.pending, ([id, item]) => ({
      id,
      name: item.name,
      origin: item.origin,
      arguments: item.arguments,
    }));
  }
  answer(id: string, ok: boolean) {
    this.pending.get(id)?.finish(ok);
  }
  stop() {
    for (const item of this.pending.values()) item.finish(false);
  }

  private approve(name: string, request: AgentTurnRequest, params: unknown) {
    const id = randomUUID();
    return new Promise<boolean>((resolve) => {
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 60000);
      const finish = (ok: boolean) => {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", cancel);
        this.pending.delete(id);
        resolve(ok);
      };
      this.pending.set(id, { name, origin: request.source.scope, arguments: JSON.stringify(params), finish });
      request.signal?.addEventListener("abort", cancel, { once: true });
      if (request.signal?.aborted) cancel();
      if (!request.signal?.aborted) this.onRequest?.(id);
      request.onProgress?.("请在管理后台的通知中心授权");
    });
  }

  tools(request: AgentTurnRequest): ToolDefinition[] {
    return this.servers().flatMap((server) =>
      server.tools
        .filter((tool) => server.allowed.includes(tool.name))
        .map((tool) => ({
          name:
            "mcp_" +
            stableId(server.name + "/" + tool.name).slice(0, 10) +
            "_" +
            tool.name.replace(/[^\w-]/g, "_").slice(0, 44),
          label: server.name + " / " + tool.name,
          description: (server.name + " " + tool.name + " " + (tool.description ?? "")).slice(0, 1500),
          parameters: tool.inputSchema as ToolDefinition["parameters"],
          execute: async (_id: string, params: unknown) => {
            if (server.ask && !(await this.approve(server.name + " / " + tool.name, request, params)))
              throw new Error("未获授权");
            if (!this.servers().includes(server) || !server.allowed.includes(tool.name)) throw new Error("授权已失效");
            const result = await connect(
              server.config,
              (client) =>
                client.callTool(
                  {
                    name: tool.name,
                    arguments: params as Record<string, unknown>,
                  },
                  undefined,
                  { timeout: 45000, signal: request.signal },
                ),
              request.signal,
            );
            if (result.isError) throw new Error("MCP 工具执行失败");
            return {
              content: [{ type: "text" as const, text: JSON.stringify(result.content ?? result).slice(0, 32000) }],
              details: {},
            };
          },
        })),
    );
  }
}
