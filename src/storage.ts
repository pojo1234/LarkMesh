/** 提供数据目录、顺序写入、文件幂等和原子替换等共用存储能力。 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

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

/** 按分组持久化后台配置，只在原子写入成功后更新当前快照。 */
export class SettingsFile<T extends object> {
  private readonly queue = new WriteQueue();

  /** 仅由 open 在各组通过校验后构造。 */
  private constructor(private readonly path: string, readonly current: Partial<T>) {}

  /** 只读取声明过的配置组，各组的字段规则由调用方决定。 */
  static async open<T extends object>(
    path: string, keys: readonly (keyof T)[], parse: (key: keyof T, value: T[keyof T]) => T[keyof T],
  ) {
    const stored = await readJson<Partial<T>>(path);
    const current: Partial<T> = {};
    for (const key of keys) {
      const value = stored?.[key];
      if (value !== undefined) current[key] = parse(key, value);
    }
    return new SettingsFile<T>(path, current);
  }

  /** 排队后再读取旧值，避免并发修改相互覆盖。 */
  update<K extends keyof T>(key: K, change: (previous?: T[K]) => T[K] | Promise<T[K]>): Promise<T[K]> {
    return this.queue.run(this.path, async () => {
      const value = await change(this.current[key]);
      await atomicWrite(this.path, JSON.stringify({ ...this.current, [key]: value }));
      this.current[key] = value;
      return value;
    });
  }
}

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
    paths.memory,
    paths.piAgent,
    paths.sessions,
    paths.workspaces,
  ];
  await Promise.all(directories.map((path) => mkdir(path, { recursive: true })));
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

/** 仅在文件不存在时返回空值，损坏的 JSON 交给调用者处理。 */
async function readJson<T>(path: string): Promise<T | undefined> {
  const text = await readText(path);
  return text === undefined ? undefined : JSON.parse(text) as T;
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
