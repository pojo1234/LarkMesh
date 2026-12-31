window.centerPages = {
  sessions: ["会话中心", "搜索 Web Chat、飞书、企业微信和钉钉的当前会话，查看上下文和工具调用。"],
  notifications: ["通知中心", "处理待审批的操作，查看后台对话和定时任务结果。"],
  browser: ["浏览器管理", "管理助手对浏览器的访问权限。"],
};
let openTaskId = "";
let liveSummary;
let noticeView;
let pollGeneration = 0;
const sessionFilters = { channel: "", query: "", offset: 0 };

async function renderCenter(key) {
  const root = document.createElement("div");
  root.className = "studio";
  content.replaceChildren(root);
  if (key === "browser") {
    root.innerHTML = panel(
      "浏览器操作",
      '<div class="panel-body helper" id="browser-note">此功能暂未开放，当前版本无法开启。</div>',
      `<div class="actions">${badge("已关闭")}
        <button type="button" class="switch" role="switch" aria-label="启用浏览器操作" aria-checked="false" aria-describedby="browser-note" disabled>
          <span aria-hidden="true"></span>
        </button></div>`,
    );
    return;
  }
  if (key === "notifications") {
    noticeView = { root, unread: false };
    return readNotices();
  }
  await sessionList(root);
}

function renderLiveWork() {
  const summary = content.querySelector(".st-summary");
  if (!summary || page() !== "home") return;
  let area = byId("live-work");
  if (!area) {
    area = document.createElement("div");
    area.id = "live-work";
    summary.after(area);
  }
  if (!liveSummary) return;
  const { pending, running } = liveSummary;
  const html =
    (pending.length
      ? stRow(
          "有 " + pending.length + " 项操作等待审批",
          "批准前请核对请求来源和操作内容。",
          stButton("review", "查看请求", true),
        )
      : "") + liveRows(running);
  const next = html ? panel("正在进行", html) : "";
  if (area.innerHTML !== next) area.innerHTML = next;
  bindStudio(area, (action, id, runId) => liveAction(action, id, runId));
}
function liveRows(running) {
  return running
    .map((run) =>
      stRow(
        run.title,
        date(run.startedAt) + " 开始 · " + (run.tool ? "正在调用 " + run.tool : run.tools + " 次工具调用"),
        stButton("open:" + run.id, "查看") + (run.stopping ? "" : stButton("stop:" + run.id + ":" + run.runId, "停止")),
        badge(run.stopping ? "停止中" : "生成中", "warn"),
      ),
    )
    .join("");
}
async function liveAction(action, id, runId) {
  if (action === "review") location.hash = "notifications";
  if (action === "open") goChat("", id);
  if (action === "stop") {
    await studio("cancel", { id, runId });
    await updateNotifications();
  }
}

function applySummary(data) {
  const { running, unread, pending } = data;
  liveSummary = { unread, latest: data.latest || data.items?.[0]?.id, pending, running };
  const bell = byId("notice-bell");
  const count = bell.querySelector("span");
  count.textContent = unread > 99 ? "99+" : String(unread);
  count.hidden = !unread;
  bell.classList.toggle("active-run", !!running.length);
  bell.title = `通知中心 · ${unread} 条未读，${pending.length} 项待审批，${running.length} 个对话执行中`;
  bell.setAttribute("aria-label", bell.title);
  renderLiveWork();
}
async function updateNotifications() {
  const generation = ++pollGeneration;
  const data = await studio("notifications", { brief: true });
  if (generation !== pollGeneration) return;
  if (JSON.stringify(data) !== JSON.stringify(liveSummary) || byId("notice-bell").title.startsWith("通知暂不可用")) {
    applySummary(data);
    if (noticeView?.root.isConnected) await readNotices();
  }
}
function startNotifications() {
  byId("notice-bell").onclick = () => {
    location.hash = "notifications";
  };
  dofinchDesktop?.onNoticeClick(async (id) => {
    try {
      const { items } = await studio("notifications");
      await visitNotice(items.find((item) => item.id === id));
    } catch {
      location.hash = "notifications";
    }
  });
  const connection = byId("connection");
  const state = byId("local-state");
  const tick = async () => {
    try {
      if (!document.hidden) {
        await updateNotifications();
        connection.className = "online";
        state.textContent = "本机服务运行中";
      }
    } catch {
      connection.className = "offline";
      state.textContent = "正在重新连接";
      byId("notice-bell").title = "通知暂不可用，正在重连";
    }
    setTimeout(tick, 2500);
  };
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) updateNotifications().catch(() => {});
  });
  void tick();
}
async function visitNotice(item) {
  if (item && !item.read) await readNotices({ action: "read", id: item.id });
  const old = page();
  if (item?.threadId) {
    goChat("", item.threadId);
    if (old === "chat") await loadPage();
  } else if (item?.jobId) {
    openTaskId = item.jobId;
    location.hash = "jobs";
    if (old === "jobs") await loadPage();
  } else {
    location.hash = "notifications";
    if (old === "notifications") byId("notice-pending")?.scrollIntoView({ block: "start" });
  }
}
async function readNotices(body = {}) {
  const current = noticeView;
  const data = await studio("notifications", body);
  ++pollGeneration;
  applySummary({ ...data, pending: data.pending.map((p) => p.id) });
  if (!current?.root.isConnected) return;
  const { root, unread } = current;
  const { items, pending, running } = data;
  const rows = items
    .filter((item) => !unread || !item.read)
    .map((item) => {
      const active = item.requestId && pending.some((p) => p.id === item.requestId);
      const label = item.threadId ? "查看对话" : item.jobId ? "查看任务" : active ? "去审批" : "";
      const state =
        item.state === "pending"
          ? active
            ? badge("待审批", "warn")
            : badge("已处理或过期")
          : item.state === "stopped"
            ? badge("已停止")
            : stateBadge(item.state);
      return stRow(
        item.title,
        date(item.time) +
          (item.subject ? " · " + item.subject : "") +
          " · " +
          { approval: "权限请求", chat: "Web Chat", scheduled: "定时任务" }[item.kind],
        (!item.read ? stButton("read:" + item.id, "标为已读") : "") +
          (item.jobId && item.threadId ? stButton("task:" + item.id, "查看任务") : "") +
          (label ? stButton("visit:" + item.id, label) : ""),
        (!item.read ? '<span class="unread-dot" aria-label="未读"></span> ' : "") + state,
      );
    })
    .join("");
  // 刷新进度时保留展开中的参数，便于核对审批。
  const opened = new Map([...root.querySelectorAll("details[data-request]")].map((d) => [d.dataset.request, d.open]));
  const approvals = pending
    .map(
      (
        p,
        i,
      ) => `<div class="st-request"><div><strong>${esc(p.name || (p.write ? "写入 " : "读取 ") + p.target)}</strong>
    <div class="helper">${esc(p.origin)}</div>${p.arguments ? `<details data-request="${esc(p.id)}" ${opened.get(p.id) ? "open" : ""}><summary>核对调用参数</summary><pre>${esc(p.arguments)}</pre></details>` : ""}</div>
    <div class="actions">${stButton("deny:" + i, "拒绝")}${stButton("allow:" + i, "仅允许本次", true)}</div></div>`,
    )
    .join("");
  root.innerHTML =
    (approvals ? `<div id="notice-pending">${panel("等待审批", approvals, badge(pending.length, "warn"))}</div>` : "") +
    (running.length ? panel("后台对话", liveRows(running)) : "") +
    panel(
      "通知记录",
      rows || stEmpty(unread ? "没有未读通知" : "新通知会显示在这里"),
      `<div class="actions">${data.available ? stButton("desktop", data.desktop ? "关闭系统通知" : "开启系统通知") : ""}${stButton("filter", unread ? "显示全部" : "只看未读 (" + data.unread + ")")}${data.unread ? stButton("all", "全部已读") : ""}</div>`,
    );
  bindStudio(root, async (action, id, runId) => {
    if (action === "filter") {
      current.unread = !current.unread;
      return readNotices();
    }
    if (action === "task") return visitNotice({ ...items.find((item) => item.id === id), threadId: undefined });
    if (action === "visit") return visitNotice(items.find((item) => item.id === id));
    if (action === "all") return readNotices({ action: "readAll" });
    if (action === "read") return readNotices({ action, id });
    if (action === "desktop") return readNotices({ action, enabled: !data.desktop });
    if (action === "allow" || action === "deny") {
      const p = pending[id],
        ok = action === "allow";
      if (p.name) await studio("approve", { id: p.id, ok });
      else await api("workspace/access", { method: "POST", body: { id: p.id, action: ok ? "once" : "deny" } });
      const item = items.find((n) => n.requestId === p.id);
      return readNotices(item ? { action: "read", id: item.id } : {});
    }
    return liveAction(action, id, runId);
  });
}

const sessionMeta = (summary) =>
  [summary.messages + " 条消息", summary.tools + " 次工具调用", summary.tokens.toLocaleString() + " Token"].join(" · ");
async function sessionList(root) {
  const request = (root.request = Symbol());
  const channels = { "": "全部来源", web: "Web Chat", ...names };
  const { items, total } = await studio("sessions", sessionFilters);
  const { query, channel, offset } = sessionFilters;
  if (!root.isConnected || request !== root.request) return;
  const rows = items
    .map(
      (s, i) => `<div class="st-row session-row"><div>
    <div class="session-info">${logo(s.channel)}${esc(channels[s.channel])} · ${esc(date(s.updated))} ${s.running ? badge("执行中", "warn") : s.unavailable ? badge("本机无记录") : s.truncated ? badge("部分记录不可读", "warn") : ""}</div>
    <strong>${esc(s.title)}</strong><div class="session-snippet">${esc(s.preview.replace(/\*\*(.*?)\*\*/g, "$1"))}</div><div class="helper">${esc(sessionMeta(s))}</div></div>
    <div class="actions">${stButton("show:" + i, "详情")}${s.channel === "web" ? stButton("continue:" + i, "继续", true) : ""}</div></div>`,
    )
    .join("");
  root.innerHTML =
    `<form class="session-search" role="search">
    <select aria-label="会话来源">${stOptions(channels, channel)}</select>
    <input type="search" maxlength="128" aria-label="搜索会话" placeholder="搜索会话名、消息、工具或会话 ID" value="${esc(query)}">
    <button class="primary">搜索</button></form>` +
    panel(
      `全部会话 · ${total}`,
      rows || stEmpty(query || channel ? "没有匹配的会话，试试其他关键词或来源" : "发送第一条消息后，会话将在这里显示"),
      `<div class="actions">${offset ? stButton("previous", "上一页") : ""}${offset + items.length < total ? stButton("next", "下一页") : ""}</div>`,
    );
  const form = root.querySelector("form");
  form.onsubmit = (e) => {
    e.preventDefault();
    Object.assign(sessionFilters, {
      offset: 0,
      channel: form.querySelector("select").value,
      query: form.querySelector("input").value.trim(),
    });
    sessionList(root).catch((e) => showFeedback(e.message, true));
  };
  form.querySelector("select").onchange = () => form.requestSubmit();
  bindStudio(root, async (action, i) => {
    if (action === "continue") return goChat("", items[i].id);
    if (action === "show") return sessionDetail(root, items[i].id, 0);
    sessionFilters.offset = Math.max(0, offset + (action === "next" ? 40 : -40));
    await sessionList(root);
  });
}
async function sessionDetail(root, id, offset) {
  const request = (root.request = Symbol());
  const { summary, items, more } = await studio("sessions", { id, offset });
  if (!root.isConnected || request !== root.request) return;
  const controls =
    stButton("back", "返回列表") + (summary.channel === "web" ? stButton("continue", "继续对话", true) : "");
  const pager = (more ? stButton("older", "更早的消息") : "") + (offset ? stButton("later", "更新的消息") : "");
  root.innerHTML =
    `<div class="actions">${controls}</div><div class="st-summary"><div><strong>${esc(summary.title)}</strong>
    <div class="helper">${esc(summary.scope)}</div><div class="helper">${esc(sessionMeta(summary))}</div></div></div>` +
    panel(
      "对话与执行记录",
      (summary.truncated ? stEmpty("部分记录无法读取") : "") +
        (items
          .map(
            (item) => `<article class="session-entry"><strong>${esc(item.role)}</strong>
      <span class="helper">${esc([item.time ? date(item.time) : "", item.model, item.tokens ? item.tokens.toLocaleString() + " Token" : ""].filter(Boolean).join(" · "))}</span>
      <div class="answer">${formatReply(item.text)}</div>${(item.tools || []).map((tool) => badge(tool)).join(" ")}</article>`,
          )
          .join("") || stEmpty(summary.unavailable ? "当前机器没有可读取的会话文件" : "还没有消息")),
      `<div class="actions">${pager}</div>`,
    );
  bindStudio(root, (action) => {
    if (action === "back") return sessionList(root);
    if (action === "continue") return goChat("", id);
    return sessionDetail(root, id, Math.max(0, offset + (action === "older" ? 60 : -60)));
  });
  window.scrollTo(0, 0);
}
