/** 从生产依赖和编译后的白名单目录创建安装包，仓库中的 .env 和用户数据不会进入安装包。 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { build } from "electron-builder";

const require = createRequire(import.meta.url);
const stage = mkdtempSync(join(tmpdir(), "larkmesh-build-"));
const manifest = dir => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const root = manifest(".");
const desktop = manifest("apps/desktop");
const dependencies = {};
for (const dir of ["apps/desktop", "apps/web", "packages/core", "packages/database", "packages/shared"]) {
  for (const [lib, version] of Object.entries(manifest(dir).dependencies)) {
    if (!lib.startsWith("@larkmesh/")) dependencies[lib] = version;
  }
}

try {
  writeFileSync(join(stage, "package.json"), JSON.stringify({
    name: root.name, description: root.description, version: root.version, author: "LarkMesh",
    repository: root.repository, license: root.license, type: "module", main: "apps/desktop/src/main/index.cjs", dependencies,
  }, null, 2));
  for (const file of ["yarn.lock", "LICENSE"]) cpSync(file, join(stage, file));
  for (const path of ["apps/desktop", "apps/web", "packages", "skills"]) {
    cpSync(join("dist", path), join(stage, path), { recursive: true });
  }
  const yarn = process.env.npm_execpath;
  if (!yarn?.includes("yarn")) throw new Error("请通过 yarn build:desktop 构建安装包");
  execFileSync(process.execPath, [yarn, "install", "--production", "--ignore-scripts", "--frozen-lockfile", "--non-interactive"],
    { cwd: stage, stdio: "inherit" });
  // Electron 的 npm 包按需下载平台二进制，使用其校验后的本机版本。
  require("electron");
  const configPath = "apps/desktop/electron-builder.yml";
  cpSync(configPath, join(stage, "electron-builder.yml"));
  await build({
    projectDir: stage, publish: "never",
    config: {
      extends: join(stage, "electron-builder.yml"),
      directories: { output: resolve("release") },
      // 无开发者证书时，测试包保留本机构建的临时签名。
      ...(!process.env.CSC_LINK && !process.env.CSC_NAME ? { mac: { identity: "-" } } : {}),
      electronVersion: desktop.devDependencies.electron,
      electronDist: join(resolve("node_modules/electron"), "dist"),
    },
  });
} finally {
  rmSync(stage, { recursive: true, force: true });
}
