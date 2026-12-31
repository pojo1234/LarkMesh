import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, session, shell, Tray } from "electron";
import { mkdirSync, mkdtempSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { resolveDataDirectory } from "../../../../packages/shared/src/data-directory.cjs";
import { BackgroundService } from "./runtime.cjs";
import { setupUpdates } from "./updates.cjs";

const smoke = process.argv.includes("--smoke-test");
const root = resolve(__dirname, "../../../..");
const resources = join(root, "apps/desktop/resources");
const partition = "dofinch";
// 保持与安装包和旧版登录启动项相同的系统标识。
const appId = "com.larkmesh.desktop";
const appData = app.getPath("appData");
const suffix = app.isPackaged ? "" : "-dev";
const data = smoke ? mkdtempSync(join(tmpdir(), "dofinch-smoke-")) : resolveDataDirectory(
  join(appData, "DoFinch" + suffix), join(appData, "LarkMesh" + suffix),
);
mkdirSync(data, { recursive: true, mode: 0o700 });
app.setName("DoFinch");
app.setPath("userData", data);
app.setPath("sessionData", data);
app.setAppUserModelId(appId);
if (smoke || !app.isPackaged) process.env.DOFINCH_DEFAULT_WORKSPACE = join(data, "workspace");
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
  new Notification({ title: "松雀后台已停止", body: mac ? "可从菜单栏重新启动服务。" : "可从系统托盘重新启动服务。" }).show();
}, id => {
  show();
  if (win && !win.isDestroyed()) win.webContents.send("dofinch:notice", id);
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
    title: "松雀 · DoFinch", autoHideMenuBar: true, icon: join(resources, "icon.png"),
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
      preload: join(__dirname, "../preload/index.cjs"), partition,
    },
  });
  current.on("close", event => {
    if (!exiting) { event.preventDefault(); current.hide(); }
  });
  current.on("closed", () => { if (win === current) win = undefined; });
  current.webContents.on("will-navigate", event => event.preventDefault());
  current.webContents.setWindowOpenHandler(({ url }) => {
    const link = new URL(url);
    const allowed = ["my.feishu.cn", "open.feishu.cn", "work.weixin.qq.com", "open.dingtalk.com", "open-dev.dingtalk.com"];
    if (link.protocol === "https:" && !link.username && !link.password && allowed.includes(link.host)) {
      void shell.openExternal(url);
    }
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
    { label: change ? "服务切换中…" : running ? "打开松雀" : "启动松雀", enabled: available,
      click: () => running && win ? show() : void transition(true) },
    { label: "打开工作目录", enabled: available && running, accelerator: "CmdOrCtrl+Shift+O",
      click: () => void openWorkspace().catch(() => dialog.showErrorBox("无法打开目录", "工作目录不存在或不可访问。")) },
    { type: "separator" },
    { label: "重启后台服务", enabled: available && running, click: () => void transition(true) },
    { label: "停止后台服务", enabled: available && running, click: () => void transition(false) },
    { type: "separator" },
    { label: "登录时启动", type: "checkbox", enabled: app.isPackaged && !smoke,
      checked: app.isPackaged && !smoke && app.getLoginItemSettings(login).openAtLogin,
      click: item => {
        app.setLoginItemSettings({ ...login, openAtLogin: item.checked });
        menu();
      } },
    { label: "检查更新…", enabled: app.isPackaged && !smoke, click: () => checkUpdates() },
  ];
  const quit: Electron.MenuItemConstructorOptions = { label: "退出松雀", role: "quit" };
  tray.setToolTip("松雀 · DoFinch  " + (change ? "服务切换中" : running ? "运行中" : "已停止"));
  tray.setContextMenu(Menu.buildFromTemplate([...items, { type: "separator" }, quit]));
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: "appMenu" as const }] : []),
    { label: mac ? "工作区" : "松雀", submenu: [
      ...items,
      { type: "separator" }, { role: "close", label: "关闭窗口" },
      ...(mac ? [] : [quit]),
    ] },
    { role: "editMenu" }, { role: "viewMenu" }, { role: "windowMenu" },
  ]));
}

async function openWorkspace() {
  if (!service.workspace || await shell.openPath(service.workspace)) throw new Error("无法打开工作目录");
}

function setupBridge() {
  const renderer = session.fromPartition(partition);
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
  handle("dofinch:select-directory", async () => {
    const result = await dialog.showOpenDialog(win!, {
      title: "为松雀选择目录", buttonLabel: "选择目录", properties: ["openDirectory", "createDirectory"],
    });
    return result.canceled ? null : result.filePaths[0];
  });
  handle("dofinch:open-workspace", openWorkspace);
  handle("dofinch:restart", () => { setImmediate(() => void transition(true)); });
}

async function main() {
  await app.whenReady();
  if (process.platform === "win32" && app.isPackaged && !smoke) {
    // 仅在原目录升级且用户原先已启用时，更新旧登录项指向的可执行文件。
    const previous = app.getLoginItemSettings({ ...login, path: join(dirname(process.execPath), "LarkMesh.exe") });
    if (previous.openAtLogin && previous.launchItems.some(item => item.enabled && item.name === appId && item.scope === "user")) {
      app.setLoginItemSettings({ ...login, openAtLogin: true });
    }
  }
  if (mac && !app.isPackaged) app.dock?.setIcon(join(resources, "icon.png"));
  app.setAboutPanelOptions({ applicationName: "松雀 · DoFinch", iconPath: join(resources, "icon.png") });
  const icon = nativeImage.createFromPath(join(resources, mac ? "trayTemplate.png" : "tray.png"))
    .resize({ width: 18, height: 18 });
  if (mac) icon.setTemplateImage(true);
  tray = new Tray(icon);
  if (!mac) tray.on("click", show);
  setupBridge();
  if (!smoke) checkUpdates = setupUpdates(finish);
  const hidden = smoke || process.argv.includes("--background") || (mac && app.getLoginItemSettings().wasOpenedAtLogin);
  await transition(true, hidden);
  if (smoke) {
    if (!win || !/DoFinch|松雀/.test(win.webContents.getTitle())) throw new Error("松雀桌面页面加载失败");
    await transition(true, true);
    const ready = await win.webContents.executeJavaScript(
      'typeof window.dofinchDesktop?.selectDirectory === "function" && typeof window.dofinchDesktop?.restart === "function"'
    );
    if (!ready) throw new Error("松雀桌面桥接初始化失败");
    await finish();
    console.info("DoFinch desktop smoke passed");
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
