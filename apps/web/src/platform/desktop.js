const dofinchDesktop = window.dofinchDesktop ?? window.larkmeshDesktop;

/** 普通浏览器不注册原生操作，管理表单继续允许手动输入服务端路径。 */
function attachDesktopActions(container, current) {
  const bridge = dofinchDesktop;
  if (!bridge) return;
  function action(parent, label, run) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", async event => {
      event.stopPropagation();
      button.disabled = true;
      try { await run(); }
      catch { showFeedback("桌面操作未完成，请稍后重试。", true); }
      finally { button.disabled = false; }
    });
    parent.append(button);
  }
  const form = container.querySelector("#service-form");
  const actions = form.querySelector(".panel-body .actions");
  if (current.restartRequired) action(actions, "重启服务", () => {
    if (confirm("重启会暂停机器人连接并重新加载页面。确认已保存修改？")) return bridge.restart();
  });
  if (form.dataset.section === "workspace") action(actions, "打开当前工作目录", bridge.openWorkspace);
  for (const input of container.querySelectorAll("#service-directory, #service-rootDir, #service-skillsDir, #grant-path")) {
    const row = document.createElement("div");
    row.className = "native-path";
    input.replaceWith(row);
    row.append(input);
    action(row, "选择目录", async () => {
      const value = await bridge.selectDirectory();
      if (!value || !input.isConnected) return;
      if (input.disabled && form.elements.enabled) {
        form.elements.enabled.checked = true;
        form.elements.enabled.dispatchEvent(new Event("change", { bubbles: true }));
      }
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }
}
