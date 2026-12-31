/** 提供数据目录、顺序写入、文件幂等和原子替换等共用存储能力。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import dataDirectory from "../../shared/src/data-directory.cjs";

/** 同一进程内按资源键串行执行读改写，互不相关的会话和文件可并行。 */
export class WriteQueue {
  private readonly entries = new Map<string, { tail: Promise<void>; count: number }>();

  /** 先占据队列位置，只有前方恰好一个任务时才尝试合并。合并失败也不能让后续重置插队。 */
  run<T>(key: string, action: () => Promise<T>, tryJoin?: () => Promise<T | undefined>): Promise<T> {
    const entry = this.entries.get(key) ?? { tail: Promise.resolve(), count: 0 };
    this.entries.set(key, entry);
    entry.count++;
    const previous = entry.tail;
    const work = entry.count === 2 && tryJoin
      ? Promise.allSettled([previous, Promise.resolve().then(tryJoin)]).then(([, attempt]) => {
        if (attempt.status === "rejected") throw attempt.reason;
        return attempt.value === undefined ? action() : attempt.value;
      })
      : previous.then(action);
    const result = work.finally(() => {
      if (--entry.count === 0) this.entries.delete(key);
    });
    entry.tail = result.then(() => {}, () => {});
    return result;
  }
}

/** 比较扁平配置的有效字段，忽略键顺序并将缺失字段视为 undefined。 */
export function sameSettings(left: object, right: object): boolean {
  return Object.keys({ ...left, ...right }).every((key) => Reflect.get(left, key) === Reflect.get(right, key));
}

/** 轻量版数据随系统用户保存，不依赖启动目录。 */
export function defaultDataDir(env: NodeJS.ProcessEnv, platform = process.platform, home = homedir()) {
  const parent = platform === "darwin" ? join(home, "Library", "Application Support")
    : platform === "win32" ? env.APPDATA || join(home, "AppData", "Roaming")
    : env.XDG_DATA_HOME || join(home, ".local", "share");
  const mixedCase = platform === "darwin" || platform === "win32";
  return dataDirectory.resolveDataDirectory(
    join(parent, mixedCase ? "DoFinch" : "dofinch"),
    join(parent, mixedCase ? "LarkMesh" : "larkmesh"),
  );
}

export { databaseDirectory } from "../../shared/src/storage.js";

export interface DataPaths {
  root: string;
  longTermMemory: string;
  memory: string;
  piAgent: string;
  sessions: string;
  workspaces: string;
}

/** 初始化 Runtime 持久化目录，并通过探针提前验证数据卷可写。 */
export async function initDataPaths(root: string): Promise<DataPaths> {
  // 旧工作区路径仅用于升级时定位记忆。initWorkspace 负责创建实际工作目录。
  const paths: DataPaths = {
    root,
    longTermMemory: join(root, "MEMORY.md"),
    memory: join(root, "memory"),
    piAgent: join(root, "pi-agent"),
    sessions: join(root, "sessions"),
    workspaces: join(root, "workspaces"),
  };
  const directories = [
    paths.root,
    paths.piAgent,
    paths.sessions,
  ];
  await Promise.all(directories.map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
  const probe = join(root, `.write-probe-${process.pid}`);
  await writeFile(probe, "ok", { flag: "wx" });
  await rm(probe);
  return paths;
}

/** 将外部标识转换为固定长度的目录名或索引键。 */
export const stableId = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 24);

/** 先写同目录临时文件再 rename，避免进程中断留下半份 JSON/Markdown。 */
export async function atomicWrite(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

/** 首次启动时允许配置或记忆文件不存在，其他读错误继续上报。 */
export async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
