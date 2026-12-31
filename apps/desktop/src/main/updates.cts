import { app, dialog } from "electron";
import { autoUpdater } from "electron-updater";

export function setupUpdates(install: () => Promise<void>) {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
  autoUpdater.allowPrerelease = false;
  autoUpdater.on("error", () => console.warn("更新服务不可用"));
  let busy = false;
  const check = async (manual = false) => {
    if (busy || !app.isPackaged) return;
    busy = true;
    try {
      const result = await autoUpdater.checkForUpdates();
      if (!result?.isUpdateAvailable) {
        if (manual) await dialog.showMessageBox({ message: "松雀已是最新版本", detail: "DoFinch " + app.getVersion() });
        return;
      }
      const answer = await dialog.showMessageBox({
        message: "松雀有新版本可用", detail: "DoFinch " + result.updateInfo.version + " 下载完成后，可选择何时重启安装。",
        buttons: ["下载更新", "稍后"], cancelId: 1,
      });
      if (answer.response !== 0) return;
      await autoUpdater.downloadUpdate();
      const ready = await dialog.showMessageBox({
        message: "更新已下载", detail: "安装前会先停止本地服务，请确认当前任务已完成。",
        buttons: ["重启安装", "稍后"], cancelId: 1,
      });
      if (ready.response === 0) {
        await install();
        autoUpdater.quitAndInstall();
      }
    } catch {
      if (manual) dialog.showErrorBox("无法完成更新", "请检查网络、发行版本和安装包签名。");
    } finally { busy = false; }
  };
  if (app.isPackaged) {
    setTimeout(() => void check(), 30_000).unref();
    setInterval(() => void check(), 12 * 60 * 60 * 1000).unref();
  }
  return () => void check(true);
}
