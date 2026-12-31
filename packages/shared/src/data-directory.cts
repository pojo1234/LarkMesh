import { existsSync } from "node:fs";
import { join } from "node:path";

/** Electron 可能先建立空的新版缓存目录。按实际数据选择路径，避免迁移数据库和已保存的绝对路径。 */
export function resolveDataDirectory(current: string, legacy: string): string {
  if (!existsSync(legacy)) return current;
  for (const name of ["database", "sessions"]) {
    if (existsSync(join(current, name))) return current;
    if (existsSync(join(legacy, name))) return legacy;
  }
  return legacy;
}
