/** Pi 自定义文件工具按会话申请目录权限。受限 Shell 必须通过操作系统隔离，不能降级到普通 Bash。 */
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { Type } from "typebox";
import { defineTool, toolResult } from "../tools/tool.js";
import { atomicWrite } from "../storage.js";
import { noLink, type AccessContext, type WorkspaceAccess } from "../workspace.js";

export async function runShell(access: WorkspaceAccess, command: string, signal?: AbortSignal, seconds = 60) {
  const cwd = access.root;
  const writable = access.mode === "workspace";
  const shell = ["/bin/bash", "--noprofile", "--norc", "-c", command];
  let executable: string;
  let args: string[];
  if (process.platform === "darwin") {
    executable = "/usr/bin/sandbox-exec";
    const policy = `(version 1)(deny default)(import "system.sb")
      (allow process-exec process-fork sysctl-read file-read-metadata)
      (allow file-read* (subpath "/bin") (subpath "/usr/bin") (subpath (param "ROOT")))
      (allow file-write* (literal "/dev/null"))
      ${writable ? '(allow file-write* (subpath (param "ROOT")))' : ""}`;
    args = ["-D", "ROOT=" + cwd, "-p", policy, ...shell];
  } else if (process.platform === "linux" && existsSync("/usr/bin/bwrap")) {
    executable = "/usr/bin/bwrap";
    args = ["--die-with-parent", "--unshare-all", "--new-session", "--dev", "/dev", "--proc", "/proc",
      ...["/usr", "/bin", "/lib", "/lib64"].filter(p => existsSync(p)).flatMap(p => ["--ro-bind", p, p]),
      writable ? "--bind" : "--ro-bind", cwd, cwd, "--chdir", cwd, "--", ...shell];
  } else throw new Error("本机没有可用的 Shell 沙箱，请改用 read、list_files 或 write");
  const result = await promisify(execFile)(executable, args, {
    cwd, signal, timeout: Math.min(120, Math.max(1, seconds)) * 1000, maxBuffer: 512 * 1024,
    env: { PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8", HOME: cwd, TMPDIR: join(cwd, "temp") },
  });
  return result.stdout + result.stderr;
}

export function workspaceTools(access: WorkspaceAccess, ctx: AccessContext) {
  const read = createReadToolDefinition(access.root);
  const path = Type.String({ minLength: 1, maxLength: 4096 });
  const guardedRead: Pick<typeof read, "name" | "description" | "label" | "parameters" | "execute"> = {
    name: read.name, description: read.description, label: read.label, parameters: read.parameters,
    async execute(id, input, signal, update, context) {
      const target = await access.authorize(input.path, "read", ctx);
      const info = await noLink(target);
      if (!info?.isFile() || info.size > 20 * 1024 * 1024) throw new Error("仅支持 20 MB 以内的普通文件");
      return read.execute(id, { ...input, path: target }, signal, update, context);
    },
  };
  const list = defineTool({
    name: "list_files", label: "列出文件", description: "查看目录内容，外部目录需要管理员授权。",
    parameters: Type.Object({ path }),
    async execute(_id, input) {
      const dir = await access.authorize(input.path, "list", ctx);
      return toolResult((await readdir(dir)).slice(0, 500), 20000);
    },
  });
  const write = defineTool({
    name: "write", label: "写入文件", description: "写入文本，父目录须存在。优先在 outputs 下保存成果。外部目录需要管理员授权。",
    parameters: Type.Object({ path, content: Type.String({ maxLength: 2000000 }) }),
    async execute(_id, input) {
      const target = await access.authorize(input.path, "write", ctx);
      await atomicWrite(target, input.content);
      return toolResult({ path: target });
    },
  });
  const bash = defineTool({
    name: "bash", label: "沙箱命令", description: "在工作区沙箱执行离线命令。访问外部目录请使用 read、list_files、write 申请授权。",
    parameters: Type.Object({ command: Type.String({ minLength: 1 }), timeout: Type.Optional(Type.Integer({ minimum: 1 })) }),
    async execute(_id, input) {
      if (await realpath(access.root) !== access.root) throw new Error("工作目录已变更，请重启");
      return { content: [{ type: "text" as const, text: (await runShell(access, input.command, ctx.signal, input.timeout)).slice(0, 50000) }], details: {} };
    },
  });
  return [guardedRead, list, ...(access.mode === "readonly" ? [] : [write]), ...(access.mode === "full" ? [] : [bash])];
}
