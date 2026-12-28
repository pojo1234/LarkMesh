import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, session, shell, Tray } from "electron";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { BackgroundService } from "./runtime.cjs";
import { setupUpdates } from "./updates.cjs";

const smoke = process.argv.includes("--smoke-test");
const root = resolve(__dirname, "../../../..");
const data = smoke ? mkdtempSync(join(tmpdir(), "lm-smoke-")) :
  join(app.getPath("appData"), app.isPackaged ? "LarkMesh" : "LarkMesh-dev");
mkdirSync(data, { recursive: true, mode: 0o700 });
app.setPath("userData", data);
app.setAppUserModelId("com.larkmesh.desktop");
if (smoke || !app.isPackaged) process.env.LARKMESH_DEFAULT_WORKSPACE = join(data, "workspace");
const login = process.platform === "win32" ? { args: ["--background"] } : {};
const mac = process.platform === "darwin";
let win: BrowserWindow | undefined;
let tray: Tray;
let exiting = false;
let change: Promise<void> | undefined;
let checkUpdates: () => void = () => {};

const service = new BackgroundService(root, data, () => {
  win?.destroy();
  menu();
  if (smoke) return app.exit(1);
  new Notification({ title: "LarkMesh 后台已停止", body: "从系统托盘重新启动服务。" }).show();
}, id => {
  show();
  if (win && !win.isDestroyed()) win.webContents.send("lm:notice", id);
});

function show() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

async function openWindow(hidden: boolean) {
  const current = win = new BrowserWindow({
    width: 1230, height: 820, minWidth: 820, minHeight: 560, show: false,
    title: "LarkMesh", autoHideMenuBar: true,
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      preload: join(__dirname, "../preload/index.cjs"), partition: "larkmesh",
    },
  });
  current.on("close", event => {
    if (!exiting) { event.preventDefault(); current.hide(); }
  });
  current.on("closed", () => { if (win === current) win = undefined; });
  current.webContents.on("will-navigate", event => event.preventDefault());
  current.webContents.setWindowOpenHandler(({ url }) => {
    const link = new URL(url);
    if (link.protocol === "https:" && ["open.feishu.cn", "work.weixin.qq.com", "open.dingtalk.com", "feishu.cn"].some(
      domain => link.hostname === domain || link.hostname.endsWith("." + domain))) void shell.openExternal(url);
    return { action: "deny" };
  });
  await current.loadURL(service.origin + "/admin");
  if (!hidden) show();
}

async function transition(run: boolean, hidden = false) {
  if (change || exiting) return;
  change = (async () => {
    win?.destroy();
    await service.stop();
    if (!run || exiting) return;
    await service.start();
    if (!exiting) await openWindow(hidden);
  })();
  menu();
  try { await change; }
  catch (error) {
    if (smoke) throw error;
    dialog.showErrorBox("无法切换后台服务", (error as Error).message);
  } finally {
    change = undefined;
    menu();
  }
}

async function finish() {
  exiting = true;
  await change;
  await service.stop();
}

function menu() {
  const running = !!service.origin;
  const available = !change && !exiting;
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: change ? "服务切换中…" : running ? "打开 LarkMesh" : "启动后台服务", enabled: available,
      click: () => running && win ? show() : void transition(true) },
    { label: "打开工作目录", enabled: available && running, click: () => void openWorkspace().catch(() => dialog.showErrorBox("无法打开目录", "工作目录不存在或不可访问。")) },
    { type: "separator" },
    { label: "重启后台服务", enabled: available && running, click: () => void transition(true) },
    { label: "停止后台服务", enabled: available && running, click: () => void transition(false) },
    { type: "separator" },
    { label: "登录时启动", type: "checkbox", enabled: app.isPackaged && !smoke,
      checked: app.isPackaged && !smoke && app.getLoginItemSettings(login).openAtLogin,
      click: item => app.setLoginItemSettings({ ...login, openAtLogin: item.checked }) },
    { label: "检查更新…", enabled: app.isPackaged && !smoke, click: () => checkUpdates() },
    { label: "退出 LarkMesh", click: () => app.quit() },
  ];
  tray.setContextMenu(Menu.buildFromTemplate(items));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: "appMenu" as const }] : []),
    { label: "LarkMesh", submenu: items }, { role: "editMenu" }, { role: "viewMenu" },
  ]));
}

async function openWorkspace() {
  if (!service.workspace || await shell.openPath(service.workspace)) throw new Error("无法打开工作目录");
}

function setupBridge() {
  const renderer = session.fromPartition("larkmesh");
  renderer.setPermissionRequestHandler((_contents, _request, callback) => callback(false));
  renderer.setPermissionCheckHandler(() => false);
  renderer.webRequest.onBeforeSendHeaders((details, callback) => {
    if (details.webContentsId === win?.webContents.id) service.authorize(details.url, details.requestHeaders);
    callback({ requestHeaders: details.requestHeaders });
  });
  function handle(channel: string, action: () => unknown) {
    ipcMain.handle(channel, event => {
      if (!win || event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame ||
          new URL(event.senderFrame.url).origin !== service.origin) throw new Error("无效的窗口请求");
      return action();
    });
  }
  handle("lm:select-directory", async () => {
    const result = await dialog.showOpenDialog(win!, { properties: ["openDirectory", "createDirectory"] });
    return result.canceled ? null : result.filePaths[0];
  });
  handle("lm:open-workspace", openWorkspace);
  handle("lm:restart", () => { setImmediate(() => void transition(true)); });
}

async function main() {
  await app.whenReady();
  const icon = nativeImage.createFromPath(join(root, "apps/desktop/resources/tray.png"));
  tray = new Tray(icon.resize({ width: 18, height: 18 }));
  tray.setToolTip("LarkMesh");
  if (!mac) tray.on("click", show);
  setupBridge();
  if (!smoke) checkUpdates = setupUpdates(finish);
  const hidden = smoke || process.argv.includes("--background") || (mac && app.getLoginItemSettings().wasOpenedAtLogin);
  await transition(true, hidden);
  if (smoke) {
    if (!win || win.webContents.getTitle() !== "LarkMesh 管理后台") throw new Error("桌面管理页面加载失败");
    await transition(true, true);
    await finish();
    console.info("LarkMesh desktop smoke passed");
    app.exit(0);
  }
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => win ? show() : void transition(true));
  app.on("activate", () => win ? show() : void transition(true));
  app.on("window-all-closed", () => {});
  app.on("before-quit", event => {
    if (exiting) return;
    event.preventDefault();
    void finish().then(() => app.exit(0), () => app.exit(1));
  });
  main().catch(error => { console.error(error); app.exit(1); });
}
