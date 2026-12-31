/** 工作文件与运行时状态分离。目录授权只由本机后台决定，模型不可自行授予。 */
import { randomUUID } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ConfigError, dofinchEnv } from "./config.js";
import { databaseDirectory, atomicWrite, readText, stableId, WriteQueue, type DataPaths } from "./storage.js";

export const workspaceModes = { readonly: "只读", workspace: "工作区读写", full: "完全访问" };
export type WorkspaceMode = keyof typeof workspaceModes;
/** 原地沿用已有工作区，保留绑定真实路径的目录授权与记忆文件。 */
export function defaultWorkspace(env: NodeJS.ProcessEnv = process.env, home = homedir()) {
  const override = dofinchEnv(env, "DEFAULT_WORKSPACE")?.trim();
  if (override) return resolve(override);
  const current = resolve(home, ".dofinch", "workspace");
  const legacy = resolve(home, ".larkmesh", "workspace");
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

export function inside(base: string, path: string) {
  const rel = relative(base, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

export async function noLink(path: string) {
  const info = await lstat(path).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (info?.isSymbolicLink() || (info?.isFile() && info.nlink > 1)) throw new Error("工作文件不可使用链接");
  return info;
}

/** Docker 允许将 workspace 和 database 作为同一数据卷的兄弟目录。 */
export async function validateWorkspaceLocation(directory: string, dataDir: string) {
  const root = await realpath(directory);
  const runtime = await realpath(dataDir).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return resolve(dataDir);
  });
  const reserved = [join(runtime, "studio"),databaseDirectory(runtime), join(runtime, "pi-agent"), join(runtime, "sessions")];
  if (inside(root, runtime) || reserved.some(path => inside(path, root))) {
    throw new ConfigError("工作目录不能包含运行数据目录，也不能位于数据库、Pi 会话或配置目录中");
  }
  return root;
}

/** 首次升级仅复制旧记忆。标记跟随运行目录，切换 Workspace 时不重复导入。 */
export async function initWorkspace(paths: DataPaths, directory = defaultWorkspace()) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await validateWorkspaceLocation(directory, paths.root);
  for (const name of ["skills", "memory", "projects", "attachments", "outputs", "temp"]) {
    const path = join(root, name);
    await noLink(path);
    await mkdir(path, { recursive: true, mode: 0o700 });
  }
  const marker = join(paths.root, ".workspace-memory-v1");
  const durable = join(root, "MEMORY.md");
  await noLink(durable);
  if (!await noLink(marker)) {
    const names = ["MEMORY.md", ...(await noLink(paths.memory) ? await readdir(paths.memory) : []).filter(n => n.endsWith(".md")).map(n => join("memory", n))];
    for (const name of names) {
      const source = join(paths.root, name);
      if (!(await noLink(source))?.isFile()) continue;
      const dest = join(root, name);
      if (await noLink(dest)) {
        if (await readText(dest) !== await readText(source)) throw new ConfigError(`记忆迁移存在同名文件，请先合并：${dest}`);
      } else await copyFile(source, dest, constants.COPYFILE_EXCL);
    }
    await atomicWrite(marker, root);
  }
  if (!await noLink(durable)) await writeFile(durable, "# 共享业务知识\n", { flag: "wx", mode: 0o600 });
  paths.longTermMemory = durable;
  paths.memory = join(root, "memory");
  paths.workspaces = root;
  return root;
}

type Grant = { path: string; write: boolean; session?: string };
type Pending = Grant & { id: string; target: string; origin: string; finish: (allow: boolean) => void };
export type AccessContext = { session: string; origin: string; signal?: AbortSignal; notify?: (text: string) => void };

export class WorkspaceAccess {
  private pending = new Map<string, Pending>();
  private grants: Grant[] = [];
  private queue = new WriteQueue();
  private constructor(readonly root: string, readonly mode: WorkspaceMode, private readonly file: string) {}

  static async open(root: string, mode: WorkspaceMode, data: string) {
    const access = new WorkspaceAccess(await realpath(root), mode, join(data, "workspace-grants-" + stableId(root) + ".json"));
    const saved = await readText(access.file);
    if (saved) {
      const grants = JSON.parse(saved);
      if (!Array.isArray(grants) || !grants.every(g => typeof g.path === "string" && isAbsolute(g.path) && typeof g.write === "boolean")) {
        throw new ConfigError("目录授权记录无效");
      }
      access.grants = grants;
    }
    return access;
  }

  onRequest?: (id:string) => void;

  cancelPending() {
    for (const request of this.pending.values()) request.finish(false);
  }

  snapshot() {
    return { root: this.root, mode: this.mode, grants: this.grants,
      pending: Array.from(this.pending.values(), ({ finish, ...item }) => item) };
  }

  /** 始终按真实目标授权；新文件必须位于已存在且解析过的目录。 */
  async authorize(input: string, action: "read" | "write" | "list", ctx: AccessContext) {
    ctx.signal?.throwIfAborted();
    const write = action === "write";
    if (write && this.mode === "readonly") throw new Error("工作区处于只读模式");
    const target = resolve(this.root, input);
    const path = write ? resolve(await realpath(dirname(target)), relative(dirname(target), target)) : await realpath(target);
    if (write) await noLink(path);
    if (this.mode === "full" || inside(this.root, path) || this.grants.some(g =>
      (!g.session || g.session === ctx.session) && (!write || g.write) && inside(g.path, path))) return path;
    const folder = action === "list" ? path : dirname(path);
    if (this.pending.size >= 32) throw new Error("待审批请求过多");
    const id = randomUUID();
    await new Promise<void>((accept, reject) => {
      const cancel = () => finish(false);
      const timer = setTimeout(cancel, 90000);
      const finish = (allow: boolean) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        ctx.signal?.removeEventListener("abort", cancel);
        if (allow) accept();
        else reject(new Error("目录访问被拒绝或已超时"));
      };
      this.pending.set(id, { id, target: path, path: folder, write, origin: ctx.origin, session: ctx.session, finish });
      ctx.signal?.addEventListener("abort", cancel, { once: true });
      if (ctx.signal?.aborted) cancel();
      else {
        this.onRequest?.(id);
        ctx.notify?.("请在本机管理后台「服务配置 → Workspace」审批目录访问。");
      }
    });
    ctx.signal?.throwIfAborted();
    const approved = write ? dirname(path) : path;
    if (await realpath(approved) !== approved) throw new Error("审批期间路径已变更，请重新申请");
    if (write) await noLink(path);
    return path;
  }

  update(body: Record<string, unknown>) {
    return this.queue.run("grants", async () => {
      const { action, id, path, session } = body;
      let next = [...this.grants];
      let pending: Pending | undefined;
      if (action === "revoke") {
        next = next.filter(g => g.path !== path || g.session !== session);
      } else if (action === "add") {
        if (typeof path !== "string" || !isAbsolute(path)) throw new ConfigError("请填写绝对目录");
        const actual = await realpath(path).catch(() => "");
        if (!actual || !(await stat(actual)).isDirectory()) throw new ConfigError("目录不存在");
        next.push({ path: actual, write: false });
      } else {
        pending = this.pending.get(String(id));
        if (!pending) throw new ConfigError("申请已过期或已处理");
        if (action === "deny" || action === "once") {
          pending.finish(action === "once");
          return this.snapshot();
        }
        if (action !== "session" && action !== "always") throw new ConfigError("授权方式无效");
        next.push({ path: pending.path, write: pending.write, session: action === "session" ? pending.session : undefined });
      }
      if (next.some(g => dirname(g.path) === g.path)) throw new ConfigError("请授权具体子目录，不允许长期授权整个磁盘");
      const unique = [...new Map(next.map(g => [JSON.stringify([g.path,g.session,g.write]), g])).values()];
      await atomicWrite(this.file, JSON.stringify(unique.filter(g => !g.session)));
      this.grants = unique;
      pending?.finish(true);
      return this.snapshot();
    });
  }
}
