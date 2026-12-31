import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "../../../../packages/shared/src/desktop.js" with { "resolution-mode": "import" };

// 沙箱中不暴露通用 IPC、文件系统、访问凭据或任意路径打开能力。
const bridge: DesktopBridge = {
  onNoticeClick: listener => {
    ipcRenderer.on("dofinch:notice", (_event, id: unknown) => { if (typeof id === "string") listener(id); });
  },
  selectDirectory: () => ipcRenderer.invoke("dofinch:select-directory"),
  openWorkspace: () => ipcRenderer.invoke("dofinch:open-workspace"),
  restart: () => ipcRenderer.invoke("dofinch:restart"),
};
contextBridge.exposeInMainWorld("dofinchDesktop", bridge);
// 兼容仍在使用旧名称的页面。
contextBridge.exposeInMainWorld("larkmeshDesktop", bridge);
