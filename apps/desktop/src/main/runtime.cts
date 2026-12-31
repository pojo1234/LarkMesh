import { utilityProcess, dialog, Notification } from "electron";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { WorkerCommand, WorkerEvent } from "../../../../packages/shared/src/desktop.js" with { "resolution-mode": "import" };

interface AccessRequest {
  id: string;
  origin: string;
  target: string;
  path: string;
  write: boolean;
}

export class BackgroundService {
  private child?: Electron.UtilityProcess;
  private token = "";
  private prompting = false;
  private requested = false;
  origin = "";
  workspace = "";

  constructor(private readonly root: string, private readonly data: string, private readonly crashed: () => void, private readonly onNotice: (id:string)=>void) {}

  authorize(url: string, headers: Record<string, string>) {
    if (this.origin && new URL(url).origin === this.origin) headers["X-DoFinch-Token"] = this.token;
  }

  async start() {
    if (this.child) throw new Error("后台服务已经启动");
    this.token = randomBytes(32).toString("hex");
    const child = this.child = utilityProcess.fork(join(this.root, "apps/desktop/src/worker.js"), [], {
      serviceName: "DoFinch Runtime", cwd: this.root, stdio: "inherit",
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("后台启动超时")), 60_000);
        child.once("exit", code => {
          clearTimeout(timeout);
          if (this.child !== child) return;
          const started = !!this.origin;
          this.clear();
          if (started) this.crashed();
          else reject(new Error("后台进程启动失败，退出码 " + code));
        });
        child.on("message", (message: WorkerEvent) => {
          if (this.child !== child) return;
          if (message.type === "notice") {
            if (!Notification.isSupported()) return;
            const notice = new Notification({ title: "松雀", body: message.title });
            notice.on("click", () => { if (this.child === child) this.onNotice(message.id); });
            notice.show();
            return;
          }
          if (message.type === "access") {
            this.requested = true;
            void this.prompt();
            return;
          }
          clearTimeout(timeout);
          if (message.type === "failed") return reject(new Error(message.message));
          this.origin = "http://127.0.0.1:" + message.port;
          this.workspace = message.workspace;
          resolve();
          if (this.requested) void this.prompt();
        });
        child.postMessage({ type: "start", dataDir: this.data, token: this.token } satisfies WorkerCommand);
      });
    } catch (error) {
      await this.stop();
      throw error;
    }
  }

  private clear() {
    this.child = undefined;
    this.origin = this.workspace = this.token = "";
    this.requested = false;
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    this.clear();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => child.kill(), 32_000);
      child.once("exit", code => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error("后台未正常退出，请稍后重新启动。"));
      });
      child.postMessage({ type: "stop" } satisfies WorkerCommand);
    });
  }

  /** 审批与 Web 共用同一接口。排队期间已失效的请求由服务端再次校验。 */
  private async prompt() {
    if (!this.origin || this.prompting) return;
    this.prompting = true;
    const origin = this.origin;
    const headers = { "X-DoFinch-Token": this.token, "Content-Type": "application/json" };
    const endpoint = origin + "/admin/api/workspace/access";
    try {
      while (origin === this.origin) {
        this.requested = false;
        const response = await fetch(endpoint, { headers, redirect: "error" });
        if (!response.ok) break;
        const { pending } = await response.json() as { pending: AccessRequest[] };
        const item = pending[0];
        if (!item || origin !== this.origin) break;
        const answer = await dialog.showMessageBox({
          type: "warning", message: item.write ? "允许松雀在工作区外写入文件吗？" : "允许松雀读取工作区外的内容吗？",
          detail: ["来源  " + item.origin, "目标  " + item.target, "授权目录  " + item.path,
            "「仅本次」只允许当前操作。其余授权覆盖整个目录及其子目录，「始终允许」适用于所有会话。"].join("\n\n"),
          buttons: ["拒绝", "仅本次", "本次会话", "始终允许"], defaultId: 0, cancelId: 0, noLink: true,
        });
        if (origin !== this.origin) break;
        const result = await fetch(endpoint, {
          method: "POST", headers, redirect: "error",
          body: JSON.stringify({ id: item.id, action: ["deny", "once", "session", "always"][answer.response] }),
        });
        if (!result.ok) throw new Error("申请已过期或该目录不能被授权");
      }
    } catch {
      if (origin === this.origin) new Notification({ title: "目录授权未完成", body: "请在服务配置的 Workspace 页面核对待审批记录。" }).show();
    } finally {
      this.prompting = false;
      if (this.requested) void this.prompt();
    }
  }
}
