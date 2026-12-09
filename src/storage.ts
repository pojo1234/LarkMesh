import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface DataPaths {
  root: string;
  bindings: string;
  chats: string;
  dedup: string;
  longTermMemory: string;
  memory: string;
  piAgent: string;
  sessions: string;
  scheduledDeliveries: string;
  scheduledJobs: string;
  scheduledRuns: string;
  workspaces: string;
}

/** 初始化 Runtime 持久化目录，并通过探针提前验证数据卷可写。 */
export async function initDataPaths(root: string, createLegacyStateDirs = true): Promise<DataPaths> {
  const paths: DataPaths = {
    root,
    bindings: join(root, "bindings"),
    chats: join(root, "chats"),
    dedup: join(root, "dedup"),
    longTermMemory: join(root, "MEMORY.md"),
    memory: join(root, "memory"),
    piAgent: join(root, "pi-agent"),
    sessions: join(root, "sessions"),
    scheduledDeliveries: join(root, "scheduled-deliveries"),
    scheduledJobs: join(root, "scheduled-jobs"),
    scheduledRuns: join(root, "scheduled-runs"),
    workspaces: join(root, "workspaces"),
  };
  const directories = [
    paths.root,
    paths.memory,
    paths.piAgent,
    paths.sessions,
    paths.workspaces,
  ];
  if (createLegacyStateDirs) directories.push(
    paths.bindings,
    paths.chats,
    paths.dedup,
    paths.scheduledDeliveries,
    paths.scheduledJobs,
    paths.scheduledRuns,
  );
  await Promise.all(directories.map((path) => mkdir(path, { recursive: true })));
  const probe = join(root, `.write-probe-${process.pid}`);
  await writeFile(probe, "ok", { flag: "wx" });
  await rm(probe);
  return paths;
}

export const stableId = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 24);

/** 先写同目录临时文件再 rename，避免进程中断留下半份 JSON/Markdown。 */
export async function atomicWrite(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, contents, { mode: 0o600 });
  await rename(temporary, path);
}

export async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
