import { createHash } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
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
  workspaces: string;
}

export async function initDataPaths(root: string): Promise<DataPaths> {
  const paths: DataPaths = {
    root,
    bindings: join(root, "bindings"),
    chats: join(root, "chats"),
    dedup: join(root, "dedup"),
    longTermMemory: join(root, "MEMORY.md"),
    memory: join(root, "memory"),
    piAgent: join(root, "pi-agent"),
    sessions: join(root, "sessions"),
    workspaces: join(root, "workspaces"),
  };
  await Promise.all([
    paths.root,
    paths.bindings,
    paths.chats,
    paths.dedup,
    paths.memory,
    paths.piAgent,
    paths.sessions,
    paths.workspaces,
  ].map((path) => mkdir(path, { recursive: true })));
  const probe = join(root, `.write-probe-${process.pid}`);
  await writeFile(probe, "ok", { flag: "wx" });
  await rm(probe);
  return paths;
}

export const stableId = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 24);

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

export async function claimMessage(dedupDir: string, messageId: string): Promise<boolean> {
  const path = messageClaimPath(dedupDir, messageId);
  try {
    const handle = await open(path, "wx", 0o600);
    await handle.writeFile(JSON.stringify({ messageId, claimedAt: new Date().toISOString() }));
    await handle.close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
}

export async function releaseMessage(dedupDir: string, messageId: string): Promise<void> {
  await rm(messageClaimPath(dedupDir, messageId), { force: true });
}

const messageClaimPath = (dedupDir: string, messageId: string): string =>
  join(dedupDir, `${stableId(messageId)}.json`);
