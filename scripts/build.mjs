import { cpSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
rmSync("dist", { recursive: true, force: true });
execFileSync(process.execPath, [require.resolve("typescript/bin/tsc"), "-p", "tsconfig.json"], { stdio: "inherit" });
for (const path of ["packages/database/migrations", "apps/web/src", "apps/desktop/resources", "skills"]) {
  cpSync(path, "dist/" + path, { recursive: true });
}
