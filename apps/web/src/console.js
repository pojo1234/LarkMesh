/** 渲染本地管理后台，处理配置表单、任务操作与活动查询。 */
/** 按页面约定的唯一标识定位元素。 */
const byId = (id) => document.getElementById(id);
const content = byId("content");
const feedback = byId("feedback");
const theme = byId("theme");
const themeKey = "larkmesh.admin.theme";

const systemTheme = matchMedia("(prefers-color-scheme: dark)");
function applyTheme(value) {
  const mode = ["light", "dark"].includes(value) ? value : "auto";
  document.documentElement.dataset.theme = mode === "auto" ? (systemTheme.matches ? "dark" : "light") : mode;
  for (const button of theme.children) button.setAttribute("aria-pressed", String(button.dataset.theme === mode));
  theme.dataset.mode = mode;
}
try { applyTheme(localStorage.getItem(themeKey)); }
catch { applyTheme("auto"); }
systemTheme.addEventListener("change", () => applyTheme(theme.dataset.mode));
theme.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  applyTheme(button.dataset.theme);
  try { localStorage.setItem(themeKey, theme.dataset.mode); } catch { /* 仅本页生效 */ }
});
for (const link of document.querySelectorAll("nav a")) {
  link.title = link.textContent;
  link.setAttribute("aria-label", link.textContent);
}
byId("collapse").onclick = function () {
  const closed = byId("console").classList.toggle("collapsed");
  this.title = closed ? "展开侧栏" : "折叠侧栏";
  this.setAttribute("aria-label", this.title);
};
function icon(name) {
  return `<svg class="icon" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}
// 平台图标取自各自官网 favicon，离线加载。
function logo(id) {
  return Object.hasOwn(names, id) ? `<img class="logo" src="/admin/${id}.ico" alt="">` : "";
}
const names = { feishu: "飞书", wecom: "企业微信", dingtalk: "钉钉" };
const modes = { open: "开放", restricted: "白名单" };
const serviceNames = { model: "模型", transcription: "语音转写", skills: "Skill", workspace: "Workspace", assistant: "助手设定" };
const namesFor = { chat: ["对话调试", "使用当前模型和助手设定，不向真实渠道发送消息。"], services: ["服务配置", "管理助手设定、模型、语音转写和本地目录。"], channels: ["渠道状态", "查看连接状态、模型配置和各渠道的消息接入模式。"],
  access: ["访问权限", "按渠道设置允许使用机器人的用户和会话。"],
  jobs: ["定时任务", "查看原会话、任务状态以及最近执行结果。"],
  activity: ["运行记录", "按渠道、类型和状态筛选最近 100 条记录。"] };
const statusLabels = { connected: "已连接", ready: "已连接", connecting: "连接中", reconnecting: "重连中", idle: "未连接",
  completed: "完成", running: "执行中", failed: "失败", denied: "拒绝", pending: "待运行", skipped: "已跳过", cancelled: "已取消" };
const kinds = { message: "会话", tool: "工具", scheduled: "定时任务", admin: "管理操作" };
const operations = { workspace_permission: "调整目录授权", service_assistant_saved: "保存助手设定", service_model_saved: "保存模型配置", service_transcription_saved: "保存语音转写", service_skills_saved: "保存 Skill 配置", service_workspace_saved: "保存 Workspace 配置", bot_config_saved: "保存机器人配置", conversation: "处理消息", scheduled_run: "执行定时任务", policy_saved: "保存访问配置", pause: "暂停任务", resume: "恢复任务", run_now: "立即运行" };
let policy;
let runtime;
let services;
let selectedService = "model";
let selectedChannel = "feishu";
let visibleJobs = [];
let loading = 0;
const filters = { channel: "", kind: "", status: "", search: "" };
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" });

/** 对插入模板的动态文本进行 HTML 转义。 */
function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (symbol) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[symbol]);
}
/** 将接口时间格式化为本地可读时间。 */
function date(value) {
  if (!value) return "—";
  const time = new Date(value);
  return Number.isNaN(time.valueOf()) ? "—" : dateFormat.format(time);
}
/** 构建带状态颜色的文本标签。 */
function badge(text, tone = "") { return `<span class="badge ${tone}">${esc(text)}</span>`; }
/** 将连接状态转换为中文标签和颜色。 */
function stateBadge(state) {
  return badge(statusLabels[state] || state, ["connected", "ready", "completed"].includes(state) ? "good"
    : ["failed", "denied"].includes(state) ? "bad" : ["connecting", "reconnecting", "running"].includes(state) ? "warn" : "");
}
/** 在当前页面显示操作成功或失败提示。 */
let toastTimer;
function showFeedback(message = "", error = false) {
  clearTimeout(toastTimer);
  if (message && !error) toastTimer = setTimeout(() => showFeedback(), 3500);
  feedback.textContent = message;
  feedback.classList.toggle("error", error);
}
/** 统一发送管理请求并解析错误信息。 */
async function api(route, options = {}) {
  const response = await fetch(`/admin/api/${route}`, {
    method: options.method || "GET",
    headers: options.body === undefined ? undefined : { "Content-Type": "application/json" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `请求失败（${response.status}）`);
  return data;
}
/** 渲染带标题和空状态的可访问表格。 */
function table(headers, rows, empty, label = "数据表格", variant = "") {
  if (!rows.length) return `<p class="empty">${icon("inbox")}${esc(empty)}</p>`;
  return `<div class="table-wrap ${variant}" role="region" aria-label="${esc(label)}" tabindex="0"><table><thead><tr>${headers.map((header) => `<th scope="col">${esc(header)}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((row) => `<tr>${row}</tr>`).join("")}</tbody></table></div>`;
}
/** 组合页面的分区标题、操作区和内容。 */
function panel(heading, body, aside = "") {
  return `<section class="panel"><div class="panel-head"><h2>${esc(heading)}</h2>${aside}</div>${body}</section>`;
}

/** 展示机器人连接状态与渠道配置入口。 */
function channelsPage() {
  const enabled = runtime.channels.filter((channel) => channel.enabled);
  const connected = enabled.filter(({ state }) => ["connected", "ready"].includes(state));
  const model = runtime.model;
  content.innerHTML = `<div class="metrics">
    <div class="metric">${icon("network")}<span class="muted">已连接渠道</span><strong>${connected.length} / ${enabled.length}</strong></div>
    <div class="metric">${icon("server")}<span class="muted">调度器</span><strong>${runtime.scheduler ? "运行中" : "未启用"}</strong></div>
    <div class="metric">${icon("box")}<span class="muted">默认模型</span><strong>${model.enabled ? esc(model.modelId || model.provider) : "未启用"}</strong></div>
  </div>` + panel("渠道连接", table(["渠道", "长连接", "接入模式", "操作"], runtime.channels.map((channel) => {
    const mode = policy.settings[channel.id].mode;
    return `<td>${logo(channel.id)}<strong>${esc(names[channel.id])}</strong>${channel.cards ? '<div class="helper">AI 卡片已配置</div>' : ""}</td>
      <td class="compact">${channel.configured ? channel.enabled ? stateBadge(channel.state) : badge("已关闭") : badge("未配置")}</td>
      <td><button class="link" data-access="${channel.id}" title="编辑访问权限">${esc(modes[mode])}</button></td>
      <td><div class="actions channel-actions">
        <button type="button" class="switch" role="switch" aria-checked="${channel.enabled}" aria-label="启用${esc(names[channel.id])}渠道" data-mode="${esc(channel.id)}" ${channel.configured ? "" : 'disabled'}><span aria-hidden="true"></span></button>
        <button type="button" data-bot-config="${esc(channel.id)}" aria-label="配置机器人（${esc(names[channel.id])}）">配置机器人</button>
      </div></td>`;
  }), "暂无渠道。", "渠道连接", "channel-table"), '<span class="helper">点击接入模式可设置权限</span>')
  + panel("模型配置", `<div class="panel-body model-grid"><div><strong>提供方</strong><p class="muted">${model.enabled ? esc(model.provider) : "未启用"}</p></div>
      <div><strong>思考级别</strong><p class="muted">${model.enabled ? esc(({ low: "低", medium: "中", high: "高" })[model.thinking] || model.thinking) : "—"}</p></div>
      <div><strong>视觉能力</strong><p class="muted">${model.enabled && model.vision ? "已启用" : "未启用"}</p></div>
      </div>`, '<a class="edit-model" href="#services">编辑配置 →</a>');
}
/** 渲染各渠道的用户与会话白名单。 */
function accessPage() {
  const entry = policy.settings[selectedChannel];
  content.innerHTML = `<div class="tabs" aria-label="选择渠道">${Object.entries(names).map(([id, name]) =>
    `<button data-channel-tab="${id}" aria-pressed="${id === selectedChannel}">${logo(id)}${esc(name)}</button>`).join("")}</div>
    <form id="policy-form">${panel("接入范围", `<div class="panel-body field">
      <div class="field"><label for="mode">接入模式</label><select id="mode" name="mode">${Object.entries(modes).map(([id, label]) =>
        `<option value="${id}" ${id === entry.mode ? "selected" : ""}>${esc(label)}</option>`).join("")}</select></div>
      <input type="search" id="find-id" aria-label="查找白名单 ID" placeholder="在两份名单中查找 ID">
      <span class="helper" id="matches" role="status"></span>
      <div class="field-grid">
        <div class="field"><label for="users">允许的用户 ID</label><textarea id="users" name="users" rows="4" placeholder="每行一个用户 ID">${esc(entry.users.join("\n"))}</textarea></div>
        <div class="field"><label for="chats">允许的会话 ID</label><textarea id="chats" name="chats" rows="4" placeholder="每行一个会话 ID">${esc(entry.chats.join("\n"))}</textarea></div>
      </div><p>白名单模式下，两类名单都填写时需要同时命中。两类都为空时拒绝接入。</p></div>`)}
      <button class="primary" type="submit">保存 ${esc(names[selectedChannel])} 配置</button>
    </form>`;
  addHints(content);
}
/** 将调度规则转换为列表中的简短描述。 */
function schedule(trigger) {
  if (trigger.kind === "at") return `一次 · ${date(trigger.at)}`;
  if (trigger.kind === "every") return `每 ${trigger.intervalMinutes} 分钟`;
  return `${trigger.expression} · ${trigger.timezone}`;
}
/** 渲染定时任务及可用操作。 */
function jobsPage() {
  const rows = visibleJobs.map((job) => {
    const paused = runtime.channels.some((channel) => channel.id === job.delivery.channel && !channel.enabled);
    return `<td class="wide"><strong>${esc(job.name)}</strong><div class="helper">${esc(schedule(job.schedule))}</div></td>
      <td>${logo(job.delivery.channel)}${esc(names[job.delivery.channel] || job.delivery.channel)}
        <div class="helper" title="${esc(job.delivery.chatId)}">${esc(shortId(job.delivery.chatId))}</div></td>
      <td class="compact">${paused ? badge("渠道暂停", "warn") : job.enabled ? badge("已启用", "good") : badge("已停用")}</td>
      <td class="compact">${job.enabled ? esc(date(job.nextRunAt)) : "—"}</td>
      <td><div class="actions"><button data-job-detail="${esc(job.id)}">详情</button>
        <button data-job="${esc(job.id)}" data-action="${job.enabled ? "pause" : "resume"}">${job.enabled ? "暂停" : "恢复"}</button>
        <button data-job="${esc(job.id)}" data-action="run_now" ${paused ? "disabled" : ""}>立即运行</button></div></td>`;
  });
  content.innerHTML = panel("任务列表", table(["任务", "原会话", "状态", "下次执行", "操作"], rows,
    "还没有定时任务。可以在已接入的机器人会话中创建。", "定时任务", "jobs"), `<span class="helper">${visibleJobs.length} 项任务</span>`);
}
/** 筛选栏和服务配置共用下拉选项，值与标签都按文本转义。 */
function options(values, active) {
  return Object.entries(values).map(([value, label]) =>
    `<option value="${esc(value)}" ${value === active ? "selected" : ""}>${esc(label)}</option>`).join("");
}

function shortId(id) {
  return id?.length > 16 ? id.slice(0, 8) + "…" + id.slice(-5) : id;
}
function duration(ms) {
  if (ms == null) return "—";
  return ms < 1000 ? `${ms} ms` : ms < 60000 ? `${+(ms / 1000).toFixed(2)} s` : `${Math.floor(ms / 60000)} min ${Math.floor(ms / 1000) % 60} s`;
}
function identifier(value) {
  if (!value) return "<span>—</span>";
  return `<button type="button" class="copy" title="复制 ${esc(value)}" data-copy="${esc(value)}"><code>${esc(value)}</code>${icon("copy")}</button>`;
}
// 仅对筛选返回的样本分桶，不将截断的记录当作全量统计。
function timeline(items) {
  if (items.length < 2) return "";
  const start = Date.parse(items.at(-1).occurredAt);
  const end = Date.parse(items[0].occurredAt);
  if (!(end > start)) return "";
  const bins = Array.from({ length: 60 }, () => ({ total: 0, bad: 0 }));
  const step = (end - start) / bins.length;
  for (const item of items) {
    const bin = bins[Math.min(59, Math.floor((Date.parse(item.occurredAt) - start) / step))];
    bin.total++;
    if (item.status !== "completed") bin.bad++;
  }
  const scale = 42 / Math.max(...bins.map(bin => bin.total));
  const bars = bins.map(({ total, bad }, i) => {
    const h = scale * total;
    return `<g><title>${date(start + step * i)} 起 · ${total} 条，异常 ${bad} 条</title>
      <rect x="${i*10}" y="${46-h}" width="6" height="${h || 1}" rx="1"/>
      <rect class="fault" x="${i*10}" y="${46-h}" width="6" height="${bad*scale}"/></g>`;
  }).join("");
  return `<section class="panel trend"><div class="panel-head"><h2>当前结果 · ${items.length} 条</h2><span class="helper">完成　<span>失败或拒绝 ${bins.reduce((n,b) => n+b.bad,0)}</span></span></div>
    <svg viewBox="0 0 600 48" preserveAspectRatio="none" aria-label="当前筛选结果的时间分布">${bars}</svg>
    <div class="helper">${date(start)}<span>${date(end)}</span></div></section>`;
}
function activityRow(item, i) {
  const id = item.reference || item.scope || "—";
  return `<tr><td class="compact">${esc(date(item.occurredAt))}</td>
    <td class="compact">${logo(item.channel)}${esc(names[item.channel] || "—")}</td>
    <td>${esc(operations[item.operation] || item.operation)}<div class="helper">${esc(kinds[item.kind] || item.kind)}</div></td>
    <td><code>${esc(shortId(id))}</code></td>
    <td>${stateBadge(item.status)}</td><td class="compact">${esc(duration(item.durationMs))}</td>
    <td><button class="expand" aria-label="展开或收起记录详情" aria-expanded="false" aria-controls="record-${i}">${icon("chevron-down")}</button></td></tr>
    <tr hidden id="record-${i}"><td colspan="7"><div class="details">会话 ID ${identifier(item.scope)}运行 / 消息 ID ${identifier(item.reference)}耗时 <span>${item.durationMs == null ? "—" : esc(item.durationMs) + " ms"}</span></div></td></tr>`;
}

/** 加载并渲染当前筛选条件下的活动记录。 */
async function activityPage(view) {
  const query = new URLSearchParams(Object.entries(filters).filter(([, value]) => value));
  const items = await api(`activity?${query}`);
  if (view !== loading) return;
  content.innerHTML = `<form class="filters" id="filter-form">
    <label class="filter-field">渠道<select name="channel">${options({ "": "全部渠道", ...names }, filters.channel)}</select></label>
    <label class="filter-field">类型<select name="kind">${options({ "": "全部类型", ...kinds }, filters.kind)}</select></label>
    <label class="filter-field">状态<select name="status">${options({ "": "全部状态", completed: "完成", failed: "失败", denied: "拒绝" }, filters.status)}</select></label>
    <label class="filter-field filter-search">会话或运行 ID<input type="search" name="search" maxlength="256" value="${esc(filters.search)}"></label>
    <button type="submit" class="primary">筛选记录</button>
  </form>` + timeline(items) + panel("最近操作", items.length ? `
    <div class="table-wrap records" tabindex="0"><table><thead><tr>
    <th>时间</th><th>渠道</th><th>类型与操作</th><th>会话或运行 ID</th><th>结果</th><th>耗时</th><th></th>
    </tr></thead><tbody>${items.map(activityRow).join("")}</tbody></table></div>` :
    '<p class="empty">没有符合筛选条件的运行记录。</p>');
}

/** 解析地址中的页面名，未知页面回到渠道列表。 */
function page() { const value = location.hash.slice(1); return Object.hasOwn(namesFor, value) ? value : "channels"; }
/** 加载当前页面所需的数据并更新导航和焦点。 */
async function loadPage(forceFocus = false) {
  leaveChat();
  const view = ++loading;
  const current = page();
  byId("title").textContent = namesFor[current][0];
  byId("description").textContent = namesFor[current][1];
  for (const link of document.querySelectorAll("nav a")) {
    if (link.hash === `#${current}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  }
  if (forceFocus) { window.scrollTo(0, 0); byId("main").focus({ preventScroll: true }); }
  showFeedback();
  content.setAttribute("aria-busy", "true");
  content.innerHTML = '<div class="skeleton" role="status" aria-label="正在加载"></div>';
  byId("refresh").disabled = true;
  try {
    if (current === "chat") {
      const [status, snapshot] = await Promise.all([api("runtime"), api("services")]);
      if (view !== loading) return;
      showChat(status, snapshot.skills.items);
    } else if (current === "channels") {
      const [status, snapshot] = await Promise.all([api("runtime"), api("policy")]);
      if (view !== loading) return;
      runtime = status; policy = snapshot; channelsPage();
    } else if (current === "services") {
      const snapshot = await api(selectedService === "skills" ? "services" : "services?skills=0");
      if (view !== loading) return;
      services = snapshot;
      servicesPage();
    } else if (current === "access") {
      const snapshot = await api("policy");
      if (view !== loading) return;
      policy = snapshot; accessPage();
    } else if (current === "jobs") {
      const [jobs, status] = await Promise.all([api("jobs"), api("runtime")]);
      if (view !== loading) return;
      visibleJobs = jobs; runtime = status; jobsPage();
    } else {
      await activityPage(view);
    }
  } catch (error) {
    if (view === loading) { content.replaceChildren(); showFeedback(error.message, true); }
  } finally {
    if (view === loading) {
      content.setAttribute("aria-busy", "false");
      byId("refresh").disabled = false;
    }
  }
}
/** 按配置生成带提示的输入框。 */
function serviceInput(name, label, value, { type = "text", hint = "", required = false } = {}) {
  return `<div class="field"><label for="service-${name}">${esc(label)}</label>
    <input id="service-${name}" name="${name}" type="${type}" value="${esc(value)}"${required ? " required" : ""}
      ${type === "password" ? 'autocomplete="new-password"' : 'autocomplete="off" spellcheck="false"'}
      ${hint ? `aria-describedby="service-${name}-hint"` : ""}>
    ${hint ? `<p id="service-${name}-hint">${esc(hint)}</p>` : ""}</div>`;
}
/** 按当前配置生成下拉选项。 */
function serviceSelect(name, label, choices, active) {
  return `<div class="field"><label for="service-${name}">${esc(label)}</label><select id="service-${name}" name="${name}">
    ${options(choices, active)}
    </select></div>`;
}
/** 生成服务配置中的布尔开关。 */
function serviceCheck(name, label, checked) {
  return `<label class="check-label"><input type="checkbox" name="${name}" ${checked ? "checked" : ""}>${esc(label)}</label>`;
}
/** 仅展示已有密钥状态，不回填密钥内容。 */
function keyField(heading, hasKey) {
  return serviceInput("apiKey", heading, "", { type: "password",
    hint: hasKey ? "已保存密钥。留空会保留原值。" : "尚未配置密钥。保存后不会显示密钥原文。" });
}
/** 按分组展示模型、工作区及助手配置。 */
function servicesPage() {
  const current = services[selectedService];
  const isAssistant = selectedService === "assistant";
  let fields;
  let extra = "";
  if (isAssistant) {
    fields = `${serviceInput("name", "助手名称", current.name, { required: true, hint: "修改名称后需重启服务。" })}<div class="field">
      <label for="service-instructions">角色与回答方式</label>
      <textarea id="service-instructions" name="instructions" rows="7" maxlength="${esc(current.maxLength)}"
        aria-describedby="service-instructions-hint">
${esc(current.instructions || current.defaultInstructions)}</textarea>
      <p id="service-instructions-hint">描述助手的职责和回答风格。留空使用默认设定，保存后对下一轮对话生效。</p>
    </div>`;
  } else if (selectedService === "model") {
    fields = `<div class="field-grid">${serviceCheck("enabled", "启用模型", current.enabled)}${serviceCheck("vision", "启用视觉能力", current.vision)}</div>
      <div class="field-grid">${serviceInput("provider", "提供方标识", current.provider, { required: true })}
        ${serviceInput("modelId", "模型 ID", current.modelId)}
        ${serviceSelect("api", "API 协议", current.modelApis, current.api)}
        ${serviceSelect("thinkingLevel", "思考级别", current.thinkingLevels, current.thinkingLevel)}
      </div>
      <div class="field-grid">${serviceInput("baseUrl", "模型服务地址", current.baseUrl, { type: "url", hint: "填写 API 基址。OpenAI 地址通常以 /v1 结尾；Anthropic 官方地址是 https://api.anthropic.com。" })}
        ${keyField("API Key", current.hasKey)}
      </div>`;
  } else if (selectedService === "transcription") {
    fields = `${serviceInput("url", "语音转写地址", current.url, { type: "url", hint: "填写完整的 /audio/transcriptions 地址。留空关闭转写服务。" })}
      <div class="field-grid">${serviceInput("model", "转写模型", current.model, { required: true })}${keyField("API Key", current.hasKey)}</div>`;
  } else if (selectedService === "skills") {
    fields = serviceInput("directory", "Skill 目录", current.directory, { required: true, hint: "填写服务进程可访问的目录。" });
    extra = panel("当前识别的 Skill", table(["Skill", "来源", "调用方式"], current.items.map((item) =>
      `<td>${esc(item.name)}</td><td>${esc(item.source)}</td><td>${item.invocation === "command" ? "仅显式调用" : "Agent 可直接调用"}</td>`),
    "当前没有识别到 Skill。", "当前识别的 Skill"),
    `<span class="helper">${current.items.length} 个 Skill${current.issueCount ? ` · ${current.issueCount} 条加载诊断` : ""}</span>`)
    + (current.restartRequired ? `<p class="helper">当前运行中的 Skill 目录为 <code>${esc(current.activeDirectory)}</code>。</p>` : "");
  } else {
    fields = `<div class="workspace-summary">${icon("box")}<div><strong>当前工作目录</strong>
      <code>${esc(current.activeRoot)}</code></div>${badge(current.modes[current.activeMode], current.activeMode === "full" ? "warn" : "good")}</div>
      <div class="field-grid">${serviceSelect("mode", "文件访问权限", current.modes, current.mode)}
      ${serviceCheck("enabled", "使用自定义工作目录", current.enabled)}</div>
      <p id="mode-note" class="helper"></p>
      <div class="field-grid">${serviceInput("rootDir", "Workspace 目录", "", { hint: "填写已有目录，留空保留已保存路径。取消自定义可恢复默认目录。" })}
      ${serviceInput("skillsDir", "Workspace Skill 目录（可选）", "", { hint: "留空沿用已保存目录，未指定时使用 skills。" })}</div>
      ${serviceCheck("clearSkills", "移除自定义 Skill 目录", false)}
      <p class="helper">系统默认目录：${esc(current.defaultRoot)}</p>`;
    extra = `<section class="panel"><div id="grant-list"></div>
      <div class="panel-body actions"><input id="grant-path" placeholder="输入外部目录的绝对路径" aria-label="外部只读目录">
      <button data-grant="add">添加只读目录</button></div></section>`;

  }
  const label = serviceNames[selectedService];
  content.innerHTML = `<div class="tabs" aria-label="服务类别">${Object.entries(serviceNames).map(([id, name]) =>
    `<button type="button" data-service-tab="${id}" aria-pressed="${id === selectedService}">${esc(name)}</button>`).join("")}</div>
    <form class="config-form" id="service-form" data-section="${selectedService}">
      ${panel(isAssistant ? label : label + "设置", `<div class="panel-body">${fields}
        <p id="service-feedback" class="feedback" role="status" aria-atomic="true"></p>
        <div class="actions">
          <button class="primary" type="submit" id="service-save">${isAssistant ? "保存设定" : `保存${esc(label)}配置`}</button>
          ${["model","transcription"].includes(selectedService) ? '<button type="button" id="test-model">测试连接</button>' : ""}
        </div>
        ${isAssistant ? "" : `<p class="helper">保存后重启服务生效。${selectedService === "model" ? "测试连接发送一次短模型请求，不会保存配置。" : selectedService === "transcription" ? "测试会发送 1 秒静音，可能产生费用，不保存配置。" : ""}</p>`}
      </div>`, `<div class="actions">${isAssistant ? badge(current.instructions ? "自定义" : "默认设定") : badge(services.databaseDriver === "pglite" ? "本地 PGlite" : "PostgreSQL")}${current.restartRequired ? badge("待重启", "warn") : ""}</div>`)}
    </form>${extra}`;
  addHints(content);
  if (selectedService === "workspace") {
    const form = byId("service-form");
    const updateMode = () => {
      const custom = form.elements.enabled.checked;
      for (const name of ["rootDir", "skillsDir", "clearSkills"]) form.elements[name].disabled = !custom;
      const mode = form.elements.mode.value;
      byId("mode-note").textContent = {
        readonly: "可检索文件和记忆，不可写入、保存新记忆或接收附件。",
        workspace: "工作区内可读写，外部文件操作需授权。受限 Shell 仅在系统沙箱可用时运行。",
        full: "完全访问将允许机器人调用未隔离的 Bash，读取和修改服务账号可访问的文件。"
      }[mode];
      byId("mode-note").classList.toggle("danger", mode === "full");
    };
    form.addEventListener("change", updateMode);
    updateMode();
    void refreshGrants();
  }
  attachDesktopActions(content, current);
}
/** 将表单字段转换为服务配置请求。 */
function readServiceForm(form) {
  const fields = new FormData(form);
  const dto = Object.fromEntries(fields);
  dto.revision = services[form.dataset.section].revision;
  for (const key of ["enabled", "vision", "clearSkills"]) {
    if (form.elements.namedItem(key)) dto[key] = fields.has(key);
  }
  return dto;
}
/** 将校验或保存结果显示在对应配置分组。 */
function serviceFeedback(element, message, error = false) {
  element.classList.toggle("error", error);
  element.textContent = message;
}

/** 提交携带版本号的访问策略。 */
async function savePolicy(settings) {
  const updated = await api("policy", { method: "PUT", body: { revision: policy.revision, settings } });
  policy = updated;
  await loadPage();
  showFeedback("配置已保存。");
}
// 上线后将 tutorial 填为各渠道的飞书文档地址。留空时不渲染无效链接。
const setupGuides = {
  feishu: { tutorial: "", portal: "https://open.feishu.cn/app", note: "创建自建应用，启用机器人并订阅消息事件。发布应用后再接入。" },
  wecom: { tutorial: "", portal: "https://work.weixin.qq.com/", note: "创建智能机器人，开启 API 模式和长连接。测试会短暂认证尚未接入的机器人。" },
  dingtalk: { tutorial: "", portal: "https://open-dev.dingtalk.com/", note: "创建企业内部应用，添加机器人并启用 Stream 模式。请按需开通消息和卡片权限。" },
};
function guide(channel) {
  const { tutorial, portal, note } = setupGuides[channel];
  return `<div class="setup-guide"><strong>首次接入${esc(names[channel])}</strong><p>${esc(note)}</p>
    <a href="${portal}" target="_blank" rel="noopener noreferrer">前往开放平台 ↗</a>
    ${tutorial ? `<a href="${esc(tutorial)}" target="_blank" rel="noopener noreferrer">接入教程 ↗</a>` : ""}</div>`;
}

const explanations = {
  "service-provider": "用于区分模型服务商的内部名称，例如 openai。它不是模型 ID。",
  "service-api": "决定请求和响应格式。请按模型服务商的接口文档选择，协议不匹配会导致调用失败。",
  "service-thinkingLevel": "控制模型在回答前的推理量。更高的级别可能增加响应时间和费用，部分模型不支持。",
  vision: "允许模型分析收到的图片及 PDF。需要模型和接口都支持对应输入。",
  "service-url": "语音转写将收到的音频转换成文字，再交给助手处理。留空关闭外部转写，不影响渠道已提供的文字。",
  "service-model": "指定负责把音频转换成文字的语音识别模型，例如 whisper-1。它不会替换对话模型。",
  "service-directory": "所有会话共用的技能目录，加载其中的 SKILL.md。只使用可信来源的技能。",
  "service-rootDir": "助手在这里检索和处理文件，保存共享记忆、附件与成果。切换目录会切换记忆，原有 Pi 会话仍保留。",
  "service-skillsDir": "在全局技能之外加载工作区专属技能。默认使用工作区下的 skills 目录，支持相对路径。",
  "service-mode": "只读禁止助手写文件、记忆及接收附件。工作区读写允许在目录内操作。完全访问解除 Shell 沙箱，仅适合可信用户。",
  "bot-hint": "飞书 Open ID 用于识别群聊中被提及的机器人，留空自动获取。钉钉 Robot Code 用于主动发送，留空使用 Client ID。",
  cardsEnabled: "启用后使用钉钉 AI 卡片展示回复和进度。需先完成卡片配置和授权。",
  mode: "开放允许渠道可见范围内的用户访问。白名单模式可以分别限制用户和会话。",
};

/** 提示按钮置于 label 之外，避免点击帮助时改变复选框状态。 */
function addHints(root) {
  for (const label of root.querySelectorAll("label")) {
    const key = label.htmlFor || label.querySelector("input")?.name;
    if (!Object.hasOwn(explanations, key)) continue;
    const row = document.createElement("div");
    row.className = "hint-row";
    label.before(row);
    row.append(label);
    const tip = document.createElement("button");
    tip.type = "button";
    tip.className = "hint-button";
    tip.setAttribute("aria-label", label.textContent.trim() + "说明");
    tip.setAttribute("aria-describedby", "tip-" + key);
    tip.innerHTML = `ⓘ<span role="tooltip" id="tip-${key}">${esc(explanations[key])}</span>`;
    tip.onclick = () => tip.focus();
    row.append(tip);
  }
}

function permissionsPanel(data) {
  const pending = data.pending.map(item => `<div class="grant">
    <div><strong>${item.write ? "申请写入" : "申请读取"} · ${esc(item.origin)}</strong><p>${esc(item.target)}</p>
    <small>会话和永久授权范围：${esc(item.path)}</small></div>
    <div class="actions">${Object.entries({ once: "仅本次", session: "本会话", always: "始终允许", deny: "拒绝" })
      .map(([action,label]) => `<button data-grant="${action}" data-request="${esc(item.id)}">${label}</button>`).join("")}</div></div>`).join("");
  const grants = data.grants.map(item => `<div class="grant"><div>${esc(item.path)}
    <p class="helper">${item.write ? "读写" : "只读"} · ${item.session ? "仅指定会话" : "所有会话"}</p></div>
    <button data-grant="revoke" data-path="${esc(item.path)}" data-session="${esc(item.session)}">撤销</button></div>`).join("");
  return `<div class="panel-head"><h2>外部目录授权</h2>${badge(data.pending.length + " 项待审批", data.pending.length ? "warn" : "")}</div>
    <div class="panel-body">${pending || '<p class="helper">外部文件工具的申请会在这里显示，90 秒未处理自动拒绝。</p>'}
    ${grants}</div>`;
}
let accessTimer;
let accessVersion = 0;
async function refreshGrants(body) {
  const outlet = byId("grant-list");
  if (!outlet) return;
  const version = ++accessVersion;
  clearTimeout(accessTimer);
  try {
    const data = await api("workspace/access", body ? { method: "POST", body } : {});
    if (!outlet.isConnected || version !== accessVersion) return;
    const key = JSON.stringify(data);
    if (outlet.dataset.snapshot !== key) {
      outlet.innerHTML = permissionsPanel(data);
      outlet.dataset.snapshot = key;
    }
    if (body?.action === "add") byId("grant-path").value = "";
  } catch (error) {
    if (outlet.isConnected) showFeedback(error.message, true);
  } finally {
    if (outlet.isConnected && version === accessVersion) accessTimer = setTimeout(() => refreshGrants(), 4000);
  }
}

const botFields = {
  feishu: { id: "App ID", secret: "App Secret", identity: "机器人 Open ID（可选）" },
  wecom: { id: "Bot ID", secret: "Secret" },
  dingtalk: { id: "Client ID", secret: "Client Secret", identity: "Robot Code（可选）" }
};
let botView = 0;
/** 打开选中渠道的机器人配置表单。 */
async function openBotSettings(channel) {
  if (!Object.hasOwn(botFields, channel)) return;
  const view = ++botView;
  const dialog = byId("bot-settings");
  const outlet = byId("bot-content");
  byId("bot-title").innerHTML = `${logo(channel)}${names[channel]}机器人配置`;
  outlet.textContent = "正在加载…";
  dialog.showModal();
  try {
    const saved = await api(`channels/${channel}/credentials`);
    if (!dialog.open || view !== botView) return;
    const fields = botFields[channel];
    outlet.innerHTML = `<form id="bot-form" class="field" data-channel="${channel}" data-revision="${saved.revision}">
      ${guide(channel)}<div class="field"><label for="bot-id">${fields.id}</label>
        <input id="bot-id" name="id" value="${esc(saved.id)}" maxlength="256" required spellcheck="false"></div>
      <div class="field"><label for="bot-secret">${fields.secret}</label>
        <input id="bot-secret" name="secret" type="password" aria-describedby="bot-secret-help" autocomplete="new-password" maxlength="4096" ${saved.hasSecret ? "" : "required"}>
        <p id="bot-secret-help">${saved.hasSecret ? "密钥已配置，留空保留现有密钥。更换机器人 ID 时需要重新填写。" : "请输入机器人密钥。保存后不会显示密钥原文。"}</p></div>
      ${fields.identity ? `<div class="field"><label for="bot-hint">${fields.identity}</label>
        <input id="bot-hint" name="identityHint" value="${esc(saved.identityHint)}" maxlength="256" spellcheck="false"></div>` : ""}
      ${channel === "feishu" ? `<div class="field"><label for="bot-limit">图片大小上限（字节）</label>
        <input id="bot-limit" name="maxImageBytes" type="number" min="1" max="20000000" required value="${esc(saved.maxImageBytes)}"></div>` : ""}
      ${channel === "dingtalk" ? `<label><input type="checkbox" name="cardsEnabled" ${saved.cardsEnabled ? "checked" : ""}> 启用 AI 卡片</label>` : ""}
      <p class="error-text" role="alert" tabindex="-1" hidden></p>
      <p class="feedback" id="bot-test" role="status"></p>
      <div class="actions"><button type="submit" value="test">测试连接</button>
        <button type="submit" class="primary">保存机器人配置</button></div>
    </form>`;
    addHints(outlet);
    byId("bot-form").oninput = () => { byId("bot-test").textContent = ""; outlet.querySelector("[role=alert]").hidden = true; };
  } catch (error) {
    if (view === botView) outlet.textContent = error.message;
  }
}

byId("bot-settings").addEventListener("close", () => {
  if (!byId("bot-settings").open) {
    botView++;
    byId("bot-content").replaceChildren();
  }
});
byId("bot-content").addEventListener("submit", async (event) => {
  const form = event.target;
  if (!form.matches("#bot-form")) return;
  event.preventDefault();
  const button = event.submitter;
  const view = botView;
  const channel = form.dataset.channel;
  const fields = new FormData(form);
  const errorMessage = form.querySelector("[role=alert]");
  errorMessage.hidden = true;
  const testing = button?.value === "test";
  const output = byId("bot-test");
  for (const el of form.querySelectorAll("button,input")) el.disabled = true;
  try {
    output.textContent = testing ? "正在验证机器人凭据…" : "";
    const result = await api(`channels/${channel}/${testing ? "test" : "credentials"}`, { method: testing ? "POST" : "PUT", body: {
      revision: Number(form.dataset.revision), maxImageBytes: Number(fields.get("maxImageBytes")),
      id: fields.get("id"), secret: fields.get("secret"),
      identityHint: fields.get("identityHint") ?? "", cardsEnabled: fields.has("cardsEnabled"),
    } });
    if (testing) {
      output.textContent = result.message + " · " + duration(result.durationMs);
      return;
    }
    if (view === botView && byId("bot-settings").open) {
      byId("bot-settings").close();
      await loadPage();
      showFeedback("机器人配置已保存。已开启的渠道会使用新配置重新连接。");
      restoreAction(`[data-bot-config="${CSS.escape(channel)}"]`);
    }
  } catch (error) {
    if (view === botView) {
      output.textContent = "";
      errorMessage.textContent = error.message;
      errorMessage.hidden = false;
      errorMessage.focus();
    }
  } finally {
    for (const el of form.querySelectorAll("button,input")) el.disabled = false;
  }
});

/** 展示任务详情和最近执行情况。 */
async function openJob(id) {
  const job = visibleJobs.find((entry) => entry.id === id);
  if (!job) return;
  const dialog = byId("job-detail");
  byId("job-title").textContent = job.name;
  const outlet = byId("job-content");
  outlet.dataset.job = id;
  outlet.innerHTML = "<p>正在加载运行记录…</p>";
  dialog.showModal();
  try {
    const runs = await api(`jobs/${encodeURIComponent(id)}/runs`);
    if (!dialog.open || outlet.dataset.job !== id) return;
    outlet.innerHTML = `<p class="muted">${esc(job.delivery.scope)} · 创建者 ${esc(job.creatorOpenId)}</p>
      <p class="muted">原会话 ID · ${esc(job.delivery.chatId)}</p>
      <pre>${esc(job.instruction)}</pre><h2>执行历史</h2>` + table(["计划时间", "运行 ID", "状态", "投递数"], runs.map((run) =>
      `<td class="compact">${esc(date(run.scheduledAt))}</td><td class="wide">${esc(run.id)}</td>
      <td>${stateBadge(run.status)}${run.error ? `<div class="helper">${esc(run.error)}</div>` : ""}</td><td>${esc(run.deliveries)}</td>`), "还没有执行记录。");
  } catch (error) {
    if (outlet.dataset.job === id) outlet.textContent = error.message;
  }
}

/** 在触发即时执行前展示具体任务供确认。 */
function confirmRun(job) {
  const dialog = byId("run-confirm");
  byId("run-description").textContent = `「${job.name}」将进入执行队列，结果会发送到原会话。`;
  dialog.returnValue = "cancel";
  dialog.showModal();
  byId("run-title").focus();
  return new Promise((resolve) => {
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "run"), { once: true });
  });
}

/** 页面刷新后将焦点还给触发操作的控件。 */
function restoreAction(selector) {
  const control = content.querySelector(selector);
  if (control instanceof HTMLElement && !control.matches(":disabled")) control.focus({ preventScroll: true });
}

byId("refresh").addEventListener("click", async () => { await loadPage(); byId("refresh").focus(); });
window.addEventListener("hashchange", () => loadPage(true));

content.addEventListener("click", async (event) => {
  if (event.target.closest(".edit-model")) selectedService = "model";
  const button = event.target.closest("button") || event.target.closest("tr")?.querySelector(".expand");
  if (!button) return;
  if (button.matches(".expand")) {
    const row = byId(button.getAttribute("aria-controls"));
    row.hidden = !row.hidden;
    button.setAttribute("aria-expanded", String(!row.hidden));
    return;
  }
  if (button.dataset.copy) {
    try {
      await navigator.clipboard.writeText(button.dataset.copy);
      showFeedback("已复制 ID");
    } catch { showFeedback("复制失败，请手动选择 ID。", true); }
    return;
  }
  const { access, botConfig, mode, channelTab, jobDetail, job, action, serviceTab } = button.dataset;
  try {
    if (button.dataset.grant) {
      const { grant, request, path, session } = button.dataset;
      if ((grant === "always" || grant === "add") && !confirm("将为当前工作区的所有会话持续授权该目录，确认继续？")) return;
      button.disabled = true;
      await refreshGrants({ action: grant, id: request, path: path || byId("grant-path").value.trim(), session: session || undefined });
      return;
    }
    if (serviceTab) {
      selectedService = serviceTab;
      showFeedback();
      if (serviceTab === "skills" && !services.skills.items) await loadPage();
      else servicesPage();
      restoreAction(`[data-service-tab="${CSS.escape(serviceTab)}"]`);
      return;
    }
    if (button.id === "test-model") {
      const form = byId("service-form");
      if (!form.reportValidity()) return;
      const output = byId("service-feedback");
      byId("service-save").disabled = true;
      button.disabled = true;
      serviceFeedback(output, "正在测试连接…");
      try {
        const result = await api(`services/${form.dataset.section}/test`, { method: "POST", body: readServiceForm(form) });
        serviceFeedback(output, `${result.message || "连接成功"} · ${result.durationMs} ms`);
      } catch (error) {
        serviceFeedback(output, error.message, true);
      } finally {
        const save = form.querySelector("#service-save");
        if (save) save.disabled = false;
        if (button.isConnected) requestAnimationFrame(() => button.focus({ preventScroll: true }));
      }
      return;
    }
    if (botConfig) { await openBotSettings(botConfig); return; }
    if (access) { selectedChannel = access; location.hash = "access"; return; }
    if (channelTab) { selectedChannel = channelTab; showFeedback(); accessPage(); restoreAction(`[data-channel-tab="${CSS.escape(channelTab)}"]`); return; }
    if (jobDetail) { await openJob(jobDetail); return; }
    if (mode) {
      const settings = structuredClone(policy.settings);
      const current = runtime.channels.find((channel) => channel.id === mode);
      if (!current?.configured) return;
      button.disabled = true;
      settings[mode].enabled = !current.enabled;
      await savePolicy(settings);
      showFeedback(settings[mode].enabled ? `${names[mode]}已开启，正在连接。` : `${names[mode]}已关闭，已暂停接收消息和定时任务。`);
      restoreAction(`[data-mode="${CSS.escape(mode)}"]`);
    } else if (job && action) {
      const target = visibleJobs.find((entry) => entry.id === job);
      if (action === "run_now" && (!target || !await confirmRun(target))) return;
      button.disabled = true;
      await api(`jobs/${encodeURIComponent(job)}/action`, { method: "POST", body: { action } });
      await loadPage();
      showFeedback(action === "run_now" ? "任务已加入执行队列。" : "任务状态已更新。");
      restoreAction(`[data-job="${CSS.escape(job)}"][data-action="${action === "pause" ? "resume" : action === "resume" ? "pause" : action}"]`);
    }
  } catch (error) { showFeedback(error.message, true); }
  finally { button.disabled = false; }
});
// 搜索只更新命中预览，保存时仍提交完整名单。
content.addEventListener("input", () => {
  const find = byId("find-id");
  if (!find) return;
  const query = find.value.trim().toLowerCase();
  byId("matches").textContent = query ? ["users", "chats"].map((key) => {
    const matches = byId(key).value.split(/[\s,，]+/).filter(id => id.toLowerCase().includes(query));
    return `${key === "users" ? "用户" : "会话"} ${matches.length} 项 ${matches.slice(0, 3).join("、")}`;
  }).join(" · ") : "";
});
content.addEventListener("keydown", event => {
  if (event.target.id === "find-id" && event.key === "Enter") event.preventDefault();
});
content.addEventListener("submit", async (event) => {
  const form = event.target;
  if (form.matches("#service-form")) {
    event.preventDefault();
    const section = form.dataset.section;
    if (section === "workspace" && form.elements.mode.value === "full" && !confirm("完全访问会解除文件和命令隔离。仅在所有机器人使用者均可信时启用。确定保存？")) return;
    const output = byId("service-feedback");
    const save = form.querySelector("#service-save");
    const testButton = form.querySelector("#test-model");
    save.disabled = true;
    if (testButton) testButton.disabled = true;
    serviceFeedback(output, "正在保存…");
    try {
      const snapshot = await api(`services/${section}${section === "skills" ? "" : "?skills=0"}`, {
        method: "PUT", body: readServiceForm(form),
      });
      if (!form.isConnected) return;
      services = snapshot;
      servicesPage();
      serviceFeedback(byId("service-feedback"), section === "assistant" ? "提示词下一轮生效，名称变更需重启。" : "已保存。重启服务后生效。");
      restoreAction("#service-save");
    } catch (error) {
      serviceFeedback(output, error.message, true);
    } finally {
      save.disabled = false;
      if (testButton) testButton.disabled = false;
    }
    return;
  }
  if (form.id === "filter-form") {
    event.preventDefault();
    Object.assign(filters, Object.fromEntries(new FormData(form)));
    await loadPage();
    restoreAction("#filter-form button[type=submit]");
    return;
  }
  if (form.id !== "policy-form") return;
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const values = new FormData(form);
    const settings = structuredClone(policy.settings);
    /** 兼容粘贴的多行白名单和中英文逗号分隔的标识。 */
    const ids = (name) => String(values.get(name)).split(/[\s,，]+/).filter(Boolean);
    settings[selectedChannel] = {
      ...settings[selectedChannel], mode: values.get("mode"), users: ids("users"), chats: ids("chats"),
    };
    await savePolicy(settings);
    restoreAction("#policy-form button[type=submit]");
  } catch (error) { showFeedback(error.message, true); }
  finally { button.disabled = false; }
});

// 快捷跳转复用页面路由和服务页签，避免重复加载当前表单。
const palette = byId("palette");
const search = palette.querySelector("input");
const results = byId("results");
const destinations = [
  ...Array.from(document.querySelectorAll("nav a"), a => [a.textContent, a.hash]),
  ...Object.entries(serviceNames).map(([id, name]) => [`服务配置 / ${name}`, "#services", id]),
];
function listDestinations() {
  results.replaceChildren();
  for (const [label, hash, section] of destinations) {
    if (!label.toLowerCase().includes(search.value.trim().toLowerCase())) continue;
    const button = document.createElement("button");
    button.textContent = label;
    button.onclick = () => {
      palette.close();
      const changed = section && selectedService !== section;
      if (section) selectedService = section;
      if (page() !== hash.slice(1)) location.hash = hash;
      else if (changed) void loadPage(true);
    };
    results.append(button);
  }
  if (!results.childElementCount) results.textContent = "没有匹配的页面";
}
search.oninput = listDestinations;
byId("jump").onclick = () => {
  search.value = "";
  listDestinations();
  palette.showModal();
};
if (!/Mac|iPhone|iPad/.test(navigator.platform)) byId("jump").querySelector("kbd").textContent = "Ctrl K";
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog[open]")) {
    event.preventDefault();
    byId("jump").click();
  }
});
palette.onkeydown = (event) => {
  if (event.key === "Enter" && event.target === search) results.firstElementChild?.click();
  if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
  event.preventDefault();
  const controls = [search, ...results.children];
  controls[(controls.indexOf(event.target) + (event.key === "ArrowDown" ? 1 : -1) + controls.length) % controls.length].focus();
};
palette.addEventListener("click", event => {
  if (event.target !== palette) return;
  const box = palette.getBoundingClientRect();
  if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) palette.close();
});

void loadPage();
