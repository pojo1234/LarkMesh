const studioPages = {
  home: ["工作台", "查看助手的运行情况，继续上次的工作。"],
  chat: ["Web Chat", "会话保存在本机，可读写工作区并执行已授权的工具。"],
  files: ["工作文件", "浏览当前 Workspace 中的文档、附件和工作成果。"],
  memory: ["记忆管理", "管理可供助手检索的知识和个人偏好。"],
  models: ["模型管理", "管理连接、选择默认模型和备用模型。"],
  skills: ["Skills", "浏览技能市场，安装或更新可复用的指令。变更在下一轮对话生效。"],
  mcp: ["MCP 工具", "连接外部服务，按工具控制可用范围。"],
};
let openThread = "",
  chatDraft = "",
  fileDir = "",
  fileQuery = "";
const studio = (route, body = {}) => api("studio/" + route, { method: "POST", body });
const stButton = (key, label, primary = false) =>
  `<button type="button" data-st="${esc(key)}" class="${primary ? "primary" : ""}">${esc(label)}</button>`;
const stRow = (title, sub, actions = "", tag = "") =>
  `<div class="st-row"><div><strong>${esc(title)}</strong> ${tag}<div class="helper">${esc(sub)}</div></div><div class="actions">${actions}</div></div>`;
const stEmpty = (label) => `<p class="empty">${esc(label)}</p>`;
const stField = (name, label, value = "", type = "text") =>
  `<label class="field">${esc(label)}<input type="${type}" name="${name}" value="${esc(value)}" autocomplete="off"></label>`;
const stOptions = (items, value) =>
  Object.entries(items)
    .map(([id, label]) => `<option value="${esc(id)}" ${id === value ? "selected" : ""}>${esc(label)}</option>`)
    .join("");
const stSelect = (name, label, items, value) =>
  `<label class="field">${esc(label)}<select name="${name}">${stOptions(items, value)}</select></label>`;
function bindStudio(root, handler) {
  root.onclick = async (event) => {
    const btn = event.target.closest("[data-st]");
    if (btn) event.stopPropagation();
    if (!btn || btn.disabled) return;
    event.preventDefault();
    const output = root.querySelector(".st-feedback");
    if (output) output.textContent = "";
    btn.disabled = true;
    try {
      await handler(...btn.dataset.st.split(":"));
    } catch (error) {
      if (output) output.textContent = error.message;
      else showFeedback(error.message, true);
    } finally {
      btn.disabled = false;
    }
  };
}
function stDialog(title, body, handler) {
  const dialog = document.createElement("dialog");
  dialog.className = "st-dialog";
  dialog.innerHTML = `<div class="dialog-head"><h2>${esc(title)}</h2>${stButton("close", "关闭")}</div><form class="st-form">${body}<div role="status" class="st-feedback"></div></form>`;
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  const form = dialog.querySelector("form");
  form.onsubmit = (event) => event.preventDefault();
  bindStudio(dialog, async (action) => {
    if (action === "close") return dialog.close();
    const done = await handler(action, Object.fromEntries(new FormData(form)), form, dialog);
    if (done) {
      dialog.close();
      await loadPage();
    }
  });
  dialog.showModal();
  return form;
}
function goService(section) {
  selectedService = section;
  location.hash = "services";
}
function goChat(draft = "", id = "new", debug = false) {
  openThread = id;
  chatDraft = draft;
  location.hash = debug ? "debug" : "chat";
}
async function renderStudio(key, view) {
  const route = {
    home: "home",
    models: "profiles",
    memory: "memory",
    files: "files",
    skills: "skills",
    mcp: "servers",
  }[key];
  const [data, settings, status, jobs] = await Promise.all([
    studio(route, key === "files" ? { path: fileDir, query: fileQuery } : {}),
    ["home", "models"].includes(key) ? api("services?skills=0") : null,
    key === "home" ? api("runtime") : null,
    key === "home" ? api("jobs") : null,
  ]);
  if (view !== loading) return;
  const root = document.createElement("div");
  root.className = "studio";
  content.replaceChildren(root);
  ({ home: stHome, models: stModels, memory: stMemory, files: stFiles, skills: stSkills, mcp: stMcp })[key](
    root,
    data,
    settings,
    status,
    jobs,
  );
}
function stHome(root, data, settings, status, jobs) {
  const now = new Date();
  const today = now.toISOString().slice(0, 10);
  const usage = data.usage.filter((u) => u.date === today);
  const sum = (key) => usage.reduce((n, u) => n + Number(u[key]), 0).toLocaleString();
  const upcoming = jobs.filter(j => j.enabled && j.nextRunAt).sort((a,b) => a.nextRunAt.localeCompare(b.nextRunAt));
  const active = status.channels.filter((c) => ["connected", "ready"].includes(c.state)).length;
  const enabled = status.model.enabled;
  const guide = !data.setup && (!enabled || sessionStorage.getItem("setup") === "started");
  if (guide) sessionStorage.setItem("setup", "started");
  const workspace = settings.workspace.activeRoot;
  const folder = workspace.split(/[\\/]/).filter(Boolean).at(-1) || workspace;
  const steps = [
    ["model", "server", "连接模型", settings.model.modelId || "选择模型服务商并测试连接", enabled],
    ["assistant", "bot", "设定助手", settings.assistant.name + " · 自定义名称和回复风格", settings.assistant.revision > 1],
    ["workspace", "folder", "确认工作区", folder + " · 保存工作文件和共享记忆", !settings.workspace.restartRequired],
    ["channels", "radio", "接入机器人", "飞书、企业微信或钉钉，可选", active > 0],
  ];
  const setup = `<section id="first-steps" class="panel" ${guide ? "" : "hidden"}>
    <div class="panel-head"><h2>快速开始</h2><button data-st="skip" class="quiet">${enabled ? "完成引导" : "稍后设置"}</button></div>
    ${steps.map(([id, symbol, label, sub, done]) =>
      `<button type="button" class="step" data-st="${id}" title="${esc(id === "workspace" ? workspace : sub)}">
        ${icon(symbol)}<span><strong>${label}</strong><small>${esc(sub)}</small></span>
        ${done ? `<span class="ready">${icon("check")}已就绪</span>` : ""}${icon("chevron-right")}
      </button>`).join("")}</section>`;
  const hour = now.getHours();
  const greeting = hour < 6 || hour >= 18 ? "晚上好" : hour < 12 ? "早上好" : hour < 14 ? "中午好" : "下午好";
  const day = now.toLocaleDateString("zh-CN", { month: "long", day: "numeric" }) + "  " + now.toLocaleDateString("zh-CN", { weekday: "long" });
  const empty = (symbol, text) => `<div class="home-empty">${icon(symbol)}<p>${text}</p></div>`;
  const more = (key, label) => `<button class="quiet" data-st="${key}">${label}${icon("chevron-right")}</button>`;
  root.classList.add("dashboard");
  root.innerHTML =
    `<section class="st-summary greeting">
      <div>
        <div class="day">${day}</div>
        <h2>${enabled ? greeting : "你好"}，我是${esc(status.agentName)}</h2>
        ${enabled
          ? `<div class="current-model"><span>${esc(status.model.modelId || status.model.provider)}</span>
              <button data-st="workspace" title="${esc(workspace)}">${icon("folder")}<span>${esc(folder)}</span></button></div>`
          : `<p>连接模型，开始第一次对话。</p>`}
        <div class="actions">
          <button class="primary" data-st="${enabled ? "chat" : "model"}">${icon(enabled ? "compose" : "plus")}${enabled ? "新建对话" : "连接模型"}</button>
          <button data-st="guide" aria-controls="first-steps" aria-expanded="${guide}">${icon("settings-2")}设置引导</button>
        </div>
      </div>
    </section>
    ${setup}
    <section class="st-metrics panel" aria-label="运行概览">${[
      ["box", "今日 Token", sum("tokens"), "usage"],
      ["activity", "今日模型调用", sum("calls"), "usage"],
      ["radio", "在线渠道", `${active} <small>/ ${status.channels.length}</small>`, "channels"],
      ["calendar-clock", "已启用任务", jobs.filter(j => j.enabled).length, "jobs"],
    ].map(([symbol, label, n, action]) =>
      `<button data-st="${action}" title="${action === "usage" ? "查看模型用量（UTC）" : label}">${icon(symbol)}<span>${label}</span><b>${n}</b></button>`,
    ).join("")}</section>
    <div class="st-grid">${panel("最近对话",
      data.chats.map((t, i) => stRow(t.title.slice(0, 50), date(t.updated), more("resume:" + i, "继续"))).join("") ||
        empty("messages-square", "开始对话后，可以在这里继续"), more("chat", "新建对话"))}
    ${panel("最近文件", data.recent.map((f, i) => stRow(f.path.slice(8), date(f.modified), more("read:" + i, "查看"))).join("") ||
        empty("folder", "工作区的输出文件会出现在这里"), more("files", "全部文件"))}</div>
    ${panel(
      "待执行任务",
      upcoming.slice(0, 3).map((j, i) => {
        const blocked = !status.scheduler || status.channels.some(c => c.id === j.delivery.channel && !c.enabled);
        const channel = j.delivery.channel === "web" ? "Web Chat" : names[j.delivery.channel];
        return stRow(j.name || j.instruction, channel + " · " + date(j.nextRunAt), more("task:" + i, "详情"),
          blocked ? badge("暂不可投递", "warn") : "");
      }).join("") || empty("calendar-clock", jobs.length ? "暂无待执行计划" : "暂无计划，前往任务中心创建一个任务"),
      more("jobs", "任务中心"),
    )}
    <div id="usage" tabindex="-1">${panel(
      "模型用量 · UTC",
      table(["日期", "模型", "来源", "调用", "Token"],
        data.usage.slice().reverse().slice(0, 100).map((u) =>
          `<td>${esc(u.date)}</td><td>${esc(u.model)}</td><td>${esc(names[u.channel] || u.channel)}</td><td>${u.calls}</td><td>${u.tokens}</td>`),
        "暂无模型调用记录"),
      more("models", "管理模型"),
    )}</div>`;
  bindStudio(root, async (key, i) => {
    if (key === "guide") {
      const steps = root.querySelector("#first-steps");
      steps.hidden = !steps.hidden;
      root.querySelector("[data-st=guide]").setAttribute("aria-expanded", String(!steps.hidden));
      if (!steps.hidden) steps.scrollIntoView({ block: "nearest" });
    } else if (key === "usage") {
      byId("usage").focus();
    } else if (key === "skip") {
      await studio("setup");
      await loadPage();
    } else if (key === "task") { openTaskId = upcoming[i].id; location.hash = "jobs"; }
    else if (key === "resume") goChat("", data.chats[i].id);
    else if (key === "read") await previewFile(data.recent[i].path);
    else if (key === "model") enabled ? goService("model") : modelDialog(settings, null, true);
    else if (key === "assistant" || key === "workspace") goService(key);
    else if (key === "chat") {
      if (enabled) {
        if (!data.setup) await studio("setup");
        goChat();
      } else modelDialog(settings, null, true);
    } else location.hash = key;
  });
}
const stPresets = {
  OpenAI: ["https://api.openai.com/v1", "gpt-4o-mini"],
  Anthropic: ["https://api.anthropic.com", "", "anthropic-messages"],
  DeepSeek: ["https://api.deepseek.com", "deepseek-chat"],
  Qwen: ["https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"],
  Zhipu: ["https://open.bigmodel.cn/api/paas/v4", "glm-4-plus"],
  SiliconFlow: ["https://api.siliconflow.cn/v1", ""],
  Ollama: ["http://127.0.0.1:11434/v1", ""],
  自定义: ["", ""],
};
function modelDialog(settings, item, first = false) {
  const m = item || {},
    current = settings.model;
  const form = stDialog(
    item ? "编辑模型" : "连接模型",
    `<div class="st-grid">
    ${stSelect("preset", "服务商预设", Object.fromEntries(Object.keys(stPresets).map((k) => [k, k])), item ? "自定义" : "OpenAI")}
    ${stField("provider", "提供方", m.provider)}
    ${stSelect("api", "协议", current.modelApis, m.api)}
    ${stSelect("thinkingLevel", "思考级别", current.thinkingLevels, m.thinkingLevel || "off")}</div>
    ${stField("baseUrl", "服务地址", m.baseUrl)}${stField("apiKey", item ? "API Key · 地址不变时留空保留" : "API Key", "", "password")}
    ${stField("modelId", "模型 ID", m.modelId)}<datalist id="discovered"></datalist>
    <label class="check-label"><input type="checkbox" name="vision" ${m.vision ? "checked" : ""}> 支持视觉输入</label>
    <div class="helper">预设可修改。测试会发送一次短请求，可能产生费用。</div>
    <div class="actions">${stButton("discover", "获取模型")}${stButton("test", "测试连接")}${first ? "" : stButton("save", "保存")}${stButton("enable", "保存并设为默认", true)}</div>`,
    async (action, b, form) => {
      const res = await studio("model", {
        ...b,
        id: m.id,
        action,
        vision: !!b.vision,
        modelId: b.modelId || (action === "discover" ? "list" : ""),
      });
      const out = form.querySelector(".st-feedback");
      if (action === "test") out.textContent = "连接成功 · " + res.durationMs + " ms";
      else if (action === "discover") {
        byId("discovered").innerHTML = res.ids.map((id) => `<option value="${esc(id)}"></option>`).join("");
        form.elements.modelId.value = res.ids[0] || "";
        out.textContent = "发现 " + res.ids.length + " 个模型，在模型 ID 中选择。";
      } else return true;
    },
  );
  const e = form.elements;
  e.modelId.setAttribute("list", "discovered");
  e.preset.onchange = () => {
    const key = e.preset.value,
      [url, id, protocol] = stPresets[key];
    e.baseUrl.value = url;
    e.provider.value = key === "自定义" ? "custom" : key.toLowerCase();
    e.modelId.value = id;
    e.api.value = protocol || "openai-completions";
    e.apiKey.value = key === "Ollama" ? "ollama" : "";
  };
  if (!item) e.preset.onchange();
}
function stModels(root, data, settings) {
  const current = settings.model;
  root.innerHTML =
    panel(
      "默认连接",
      stRow(
        current.enabled ? current.modelId : "尚未启用",
        current.baseUrl || "连接后即可开始对话",
        stButton("service", "配置默认连接"),
      ),
      stButton("add", "添加模型", true),
    ) +
    panel(
      "模型列表",
      data.profiles
        .map((m, i) =>
          stRow(
            m.modelId,
            m.provider + " · " + m.baseUrl,
            stButton("edit:" + i, "编辑") +
              stButton("default:" + i, "设为默认") +
              stButton("fallback:" + i, data.fallback === m.id ? "取消备用" : "设为备用") +
              stButton("remove:" + i, "移除"),
            data.fallback === m.id ? badge("备用", "good") : "",
          ),
        )
        .join("") || stEmpty("添加模型后可在 Web Chat 单独选择"),
    ) +
    '<p class="helper">默认连接独立保存。主模型在输出或调用工具之前失败时，未附带文件的请求可转交备用模型。请确认备用服务商可接收会话内容。</p>';
  bindStudio(root, async (action, i) => {
    const m = data.profiles[i];
    if (action === "add" || action === "edit") return modelDialog(settings, m);
    if (action === "service") return goService("model");
    if (action === "remove" && !confirm("移除这个模型？默认连接不受影响。")) return;
    await studio("model", { action, id: action === "fallback" && m.id === data.fallback ? "" : m.id });
    await loadPage();
  });
}
async function previewFile(path) {
  const { name, data } = await studio("download", { path });
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const text = /\.(md|txt|csv|json|log|js|ts|py|yml|yaml|xml|html|css)$/i.test(name);
  const fragment = text
    ? formatReply(new TextDecoder().decode(bytes.slice(0, 100000))).replace(/^(#{1,4}) (.+)$/gm, "<h3>$2</h3>")
    : "该格式请下载后查看。";
  stDialog(
    name,
    `<div class="st-preview">${fragment}</div>${text && bytes.length > 100000 ? "仅预览前 100 KB" : ""}
    <div class="actions">${stButton("download", "下载")}${stButton("chat", "用于对话", true)}</div>`,
    async (action, b, form, dialog) => {
      if (action === "chat") {
        dialog.close();
        goChat("请读取工作区文件 " + JSON.stringify(path) + "，并总结主要内容。");
        return;
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    },
  );
}
function stFiles(root, data) {
  root.innerHTML = panel(
    fileDir || "Workspace",
    `<div class="panel-body actions">
    ${fileDir ? stButton("up", "上一级") : ""}<input id="st-query" aria-label="搜索文件" placeholder="搜索当前目录及子目录" value="${esc(fileQuery)}">${stButton("search", "搜索")}
    <input hidden type="file" id="st-upload">${dofinchDesktop ? stButton("native", "打开工作目录") : ""}</div>` +
      (data.entries
        .map((f, i) =>
          stRow(
            fileQuery ? f.path : f.path.split("/").pop(),
            (f.dir ? "目录" : Math.ceil(f.size / 1024) + " KB") + " · " + date(f.modified),
            stButton("open:" + i, f.dir ? "进入" : "查看"),
          ),
        )
        .join("") || stEmpty("未找到文件")) +
      (data.truncated ? '<p class="panel-body helper">结果已截断，请进入子目录缩小范围。</p>' : ""),
    data.readonly ? badge("只读") : stButton("upload", "上传文件", true),
  );
  byId("st-query").onkeydown = (e) => {
    if (e.key === "Enter") root.querySelector('[data-st="search"]').click();
  };
  byId("st-upload").onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      if (file.size > 10485760) throw new Error("文件不能超过 10 MB");
      await studio("upload", { path: fileDir, ...(await encodeAttachment(file)) });
      fileQuery = "";
      await loadPage();
    } catch (error) {
      showFeedback(error.message, true);
    }
  };
  bindStudio(root, async (key, i) => {
    if (key === "native") return dofinchDesktop.openWorkspace();
    if (key === "upload") return byId("st-upload").click();
    if (key === "open" && !data.entries[i].dir) return previewFile(data.entries[i].path);
    if (key === "up") fileDir = fileDir.split("/").slice(0, -1).join("/");
    if (key === "open") fileDir = data.entries[i].path;
    fileQuery = key === "search" ? byId("st-query").value.trim() : "";
    await loadPage();
  });
}
function stMemory(root, { items, chats }) {
  const scopes = { shared: "全局共享", user: "同一用户", conversation: "单个会话" };
  items.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
  root.innerHTML = panel(
    "记忆库",
    `<div class="actions panel-body"><input id="mem-query" placeholder="搜索正文或来源" aria-label="搜索记忆">
    <select id="mem-scope" aria-label="可见范围">${stOptions({ "": "全部范围", ...scopes })}</select>
    <select id="mem-origin" aria-label="记录渠道">${stOptions({ "": "全部来源", web: "Web Chat", ...names })}</select></div><div id="mem-items"></div>`,
    stButton("add", "添加记忆", true),
  );
  function render() {
    byId("mem-items").innerHTML =
      items
        .map((doc, i) => {
          const source = doc.sources.at(-1) || {},
            scope = doc.visibility || "shared";
          if (
            (byId("mem-origin").value && byId("mem-origin").value !== source.platform) ||
            (byId("mem-scope").value && byId("mem-scope").value !== scope) ||
            ![doc.title, doc.body, source.scope, source.senderOpenId]
              .join(" ")
              .toLowerCase()
              .includes(byId("mem-query").value.toLowerCase())
          )
            return "";
          return stRow(
            (doc.pinned ? "★ " : "") + doc.body.slice(0, 180),
            [
              names[source.platform] || "Web Chat",
              source.scope,
              doc.kind === "daily" ? "每日" : "长期",
              date(doc.updatedAt),
            ].join(" · "),
            stButton("edit:" + i, "查看与编辑") +
              stButton("pin:" + i, doc.pinned ? "取消置顶" : "置顶") +
              stButton("delete:" + i, "删除"),
            badge(scopes[scope]),
          );
        })
        .join("") || stEmpty("暂无匹配记忆");
  }
  root.oninput = render;
  render();
  bindStudio(root, async (action, i) => {
    const doc = items[i];
    if (action === "add" || action === "edit") {
      const form = stDialog(
        doc ? "编辑记忆" : "添加记忆",
        `<label class="field">记忆内容<textarea rows="7" name="body" maxlength="8000">${esc(doc?.body || "")}</textarea></label>
        ${
          doc
            ? ""
            : stSelect("kind", "类型", { durable: "长期", daily: "每日" }) +
              stSelect("visibility", "可见范围", scopes) +
              stSelect("id", "所属 Web 会话", Object.fromEntries(chats.map((c) => [c.id, c.title.slice(0, 40)]))) +
              '<p class="helper">同一用户指本机 Web 用户。全局共享对所有机器人可见。</p>'
        }
        ${stButton("save", "保存记忆", true)}`,
        async (_, b) => {
          await studio("memory", { ...b, action, id: doc?.id || (b.visibility === "conversation" ? b.id : "") });
          return true;
        },
      );
      if (!doc) {
        const change = () =>
          (form.elements.id.parentElement.hidden = form.elements.visibility.value !== "conversation");
        form.elements.visibility.onchange = change;
        change();
      }
      return;
    }
    if (action === "delete" && !confirm("永久删除这条记忆？")) return;
    await studio("memory", { action, id: doc.id });
    await loadPage();
  });
}
let showCatalog;
function skillDetails(candidate, current, source) {
  const canInstall = source && current?.revision !== candidate.revision;
  const summary = current && source ? (canInstall ? "发现源文件变更" : "与来源一致") : "技能详情";
  const dependency = candidate.bins.length
    ? candidate.bins
        .map((bin) =>
          candidate.missing
            ? badge(
                bin + (candidate.missing.includes(bin) ? " 未发现" : " 已找到"),
                candidate.missing.includes(bin) ? "warn" : "good",
              )
            : badge(bin),
        )
        .join(" ")
    : badge("未声明命令依赖");
  stDialog(
    summary + " · " + candidate.name,
    `<div class="helper">${esc(source?.github || current?.source || "官方推荐")} · 版本 ${esc(candidate.version)} · ${esc(candidate.revision.slice(0, 8))}</div>
    <strong>${esc(candidate.description)}</strong>
    <div>命令依赖　${dependency}
      ${candidate.tools.length ? `<p class="helper">声明的工具　${esc(candidate.tools.join("、"))}</p>` : ""}
      <p class="helper">只检查后台所在设备的 PATH，不执行命令。可用性还受工作区权限和系统沙箱限制。</p>
    </div>
    ${current && canInstall ? `<p>本地版本 ${esc(current.version)} · ${esc(current.revision.slice(0, 8))}。${current.modified ? "本地修改会被覆盖。" : ""}更新后技能会停用，可回滚一次。</p>` : ""}
    <details open><summary>查看 SKILL.md</summary><pre class="skill-text">${esc(candidate.content)}</pre></details>
    ${canInstall ? stButton("install", current ? "更新并停用" : "安装并停用", true) : ""}`,
    async () => {
      if (!canInstall) return;
      await studio("skill", {
        ...source,
        name: current?.name,
        revision: current?.revision,
        expected: candidate.revision,
      });
      showCatalog = false;
      return true;
    },
  );
}

function importSkill(skill, fromGithub = false) {
  stDialog(
    skill ? "更新 " + skill.name : fromGithub ? "导入社区技能" : "安装技能",
    `<p class="helper">仅导入单个 SKILL.md。安装前请确认来源可信。技能默认停用，启用后使用当前助手的工具权限。</p>
      ${
        fromGithub
          ? ""
          : `<label class="field">SKILL.md 或 ZIP<input type="file" name="file" accept=".md,.zip"></label>
      <label class="field">本地文件夹<input type="file" name="folder" webkitdirectory multiple></label>`
      }
      ${stField("github", "GitHub 公开仓库地址")}
      <p class="helper">例 https://github.com/owner/repo ，读取默认分支，仓库压缩包上限 10 MB。导入后可按来源检查更新。</p>
      ${fromGithub ? "" : `<label class="field">指令正文<textarea name="content" rows="9" placeholder="---&#10;name: my-skill&#10;description: 用途说明&#10;---&#10;技能指令">${esc(skill?.content || "")}</textarea></label>`}
      ${stButton("save", fromGithub ? "预览技能" : "继续导入", true)}`,
    async (_, b, f, dialog) => {
      const github = b.github.trim();
      if (github || fromGithub) {
        if (!github) throw new Error("请输入 GitHub 仓库地址");
        const candidate = await studio("market", { action: "preview", github });
        if (skill && candidate.name !== skill.name) throw new Error("更新时技能名称必须相同");
        if (!dialog.open) return;
        dialog.close();
        skillDetails(candidate, skill, { github });
        return;
      }
      const folder = [...f.elements.folder.files].filter((file) => file.name === "SKILL.md");
      if (f.elements.folder.files.length && folder.length !== 1) throw new Error("文件夹应包含一个 SKILL.md");
      const file = folder[0] || f.elements.file.files[0];
      if (file?.size > 10000000) throw new Error("文件过大");
      const zip = file && /\.zip$/i.test(file.name) ? (await encodeAttachment(file)).data : "";
      const content = zip ? "" : file ? await file.text() : b.content;
      await studio("skill", { name: skill?.name, revision: skill?.revision, zip, content });
      showCatalog = false;
      return true;
    },
  );
}

function stSkills(root, { managed, installed, disabled }) {
  const all = [...managed, ...installed];
  let catalog = [];
  showCatalog ??= managed.length === 0;
  root.innerHTML = `<div class="skill-bar">
      <div class="tabs" role="group" aria-label="技能视图"><button data-st="market">技能市场</button>
        <button data-st="mine">已安装 · ${all.length}</button></div>
      <div class="actions">${stButton("dir", "技能目录")}${stButton("add", "本地导入")}</div>
    </div>
    <div class="skill-controls"><input id="skill-query" type="search" placeholder="搜索技能名称、描述或来源" aria-label="搜索技能">
      ${stButton("github", "从 GitHub 导入", true)}</div>
    <div id="skill-results" aria-live="polite"></div>
    <p class="helper">安装和更新后默认停用。技能仅提供指令，请审阅后再启用。含脚本或其他资源的技能请使用技能目录。</p>`;
  const results = byId("skill-results");
  const query = byId("skill-query");
  const matches = (item) =>
    [item.name, item.title, item.description, item.source]
      .join(" ")
      .toLowerCase()
      .includes(query.value.trim().toLowerCase());
  function render() {
    root.querySelector('[data-st="market"]').setAttribute("aria-pressed", String(showCatalog));
    root.querySelector('[data-st="mine"]').setAttribute("aria-pressed", String(!showCatalog));
    if (showCatalog) {
      const cards = catalog
        .map((item, i) => {
          if (!matches(item)) return "";
          const existing = all.find((s) => s.name === item.name);
          return `<article class="panel skill-card">
          <div class="skill-title">${icon(esc(item.icon))}<h2>${esc(item.title)}</h2></div>
          <div class="helper">${esc(item.name)} · ${esc(item.version)}</div>
          <p>${esc(item.description)}</p>
          <div class="actions">${stButton("preview:" + i, "详情")}
            ${existing ? stButton("mine", existing.market ? "已安装" : "同名已安装") : stButton("install:" + i, "安装", true)}</div></article>`;
        })
        .join("");
      results.innerHTML = `<div class="skill-title"><h2>官方推荐</h2><span class="helper">随应用提供，可离线安装</span></div>
        <div class="skill-cards">${cards || stEmpty(catalog.length ? "没有符合条件的技能" : "加载技能中…")}</div>`;
      return;
    }
    const rows = all
      .map((skill, i) => {
        if (!matches(skill)) return "";
        const off = disabled.includes(skill.name);
        const meta = [skill.source, skill.version ? "版本 " + skill.version : "", skill.modified ? "本地已修改" : ""]
          .filter(Boolean)
          .join(" · ");
        return stRow(
          skill.name,
          meta,
          (skill.content ? stButton("deps:" + i, "依赖检查") + stButton("edit:" + i, "编辑与更新") : "") +
            (skill.market || skill.github ? stButton("check:" + i, "检查更新") : "") +
            (skill.rollback ? stButton("rollback:" + i, "回滚") : "") +
            (off ? "" : stButton("test:" + i, "调试")) +
            (skill.content ? stButton("remove:" + i, "卸载") : "") +
            stButton("toggle:" + i, off ? "启用" : "停用", off),
          badge(off ? "已停用" : "已启用", off ? "" : "good"),
        );
      })
      .join("");
    results.innerHTML = panel("已安装的技能", rows || stEmpty(query.value ? "没有符合条件的技能" : "尚未安装技能"));
  }
  render();
  query.oninput = render;
  studio("market")
    .then((items) => {
      if (root.isConnected) {
        catalog = items;
        render();
      }
    })
    .catch((error) => {
      if (root.isConnected) showFeedback(error.message, true);
    });
  bindStudio(root, async (action, i) => {
    if (action === "market" || action === "mine") {
      showCatalog = action === "market";
      query.value = "";
      render();
      return;
    }
    if (action === "dir") return goService("skills");
    if (action === "github") return importSkill(undefined, true);
    if (action === "install" || action === "preview") {
      const item = catalog[i];
      if (action === "preview") {
        const existing = all.find((s) => s.name === item.name);
        return skillDetails(item, existing, existing ? null : { market: item.name });
      }
      await studio("skill", { market: item.name, expected: item.revision });
      showCatalog = false;
      await loadPage();
      showFeedback("已安装 " + item.title + "，请审阅后启用。");
      return;
    }
    const skill = all[i];
    if (action === "test") return goChat("/skill:" + skill.name + " ", "", true);
    if (action === "edit" || action === "add") return importSkill(skill);
    if (action === "deps" || action === "check") {
      const candidate = await studio("market", {
        action: action === "deps" ? "dependencies" : "check",
        name: skill.name,
      });
      if (root.isConnected)
        skillDetails(candidate, skill, action === "deps" ? null : { market: skill.market, github: skill.github });
      return;
    }
    if (action === "remove" && !confirm("卸载技能并移除上一个版本？")) return;
    if (action === "rollback" && !confirm("恢复上一个版本并停用？")) return;
    await studio("skill", {
      action,
      name: skill.name,
      revision: skill.revision,
      rollback: action === "rollback",
      disabled: !disabled.includes(skill.name),
    });
    await loadPage();
  });
}
async function pollRequests(outlet, files = false) {
  if (!outlet?.isConnected) return;
  try {
    const [pending, access] = await Promise.all([studio("pending"), files ? api("workspace/access") : null]);
    if (!outlet.isConnected) return;
    const html = [...pending, ...(access?.pending || [])]
      .map(
        (
          p,
        ) => `<div class="st-request">${esc(p.name || (p.write ? "写入 " : "读取 ") + p.target)} · ${esc(p.origin)} ${p.arguments ? `<details><summary>核对调用参数</summary><pre>${esc(p.arguments)}</pre></details>` : ""}
      ${stButton((p.name ? "allow:" : "once:") + p.id, "仅本次")}${stButton((p.name ? "deny:" : "reject:") + p.id, "拒绝")}</div>`,
      )
      .join("");
    if (outlet.dataset.last !== html) {
      outlet.innerHTML = html;
      outlet.dataset.last = html;
    }
    bindStudio(outlet, async (action, id) => {
      if (["once", "reject"].includes(action))
        await api("workspace/access", { method: "POST", body: { action: action === "once" ? "once" : "deny", id } });
      else await studio("approve", { id, ok: action === "allow" });
      outlet.replaceChildren();
      delete outlet.dataset.last;
    });
  } finally {
    if (outlet.isConnected) setTimeout(() => pollRequests(outlet, files).catch(() => {}), 2500);
  }
}
function stMcp(root, servers) {
  root.innerHTML =
    `<div id="requests"></div>` +
    panel(
      "已连接的服务",
      servers
        .map(
          (server, i) => `<div class="st-server">
    ${stRow(server.name, server.transport + " · " + server.allowed.length + " / " + server.tools.length + " 个工具已启用", stButton("test:" + i, "重新测试") + stButton("remove:" + i, "移除"))}
    <div class="panel-body"><details><summary>工具授权</summary>${server.tools.map((t, j) => `<label><input type="checkbox" data-tool="${j}" ${server.allowed.includes(t.name) ? "checked" : ""}> ${esc(t.name)} <span class="helper">${esc(t.description)}</span></label>`).join("")}
    <label><input class="ask" type="checkbox" ${server.ask ? "checked" : ""}> 每次调用需审批，60 秒超时拒绝</label>${stButton("allow:" + i, "保存授权", true)}</details></div></div>`,
        )
        .join("") || stEmpty("添加一个服务，测试后选择要启用的工具"),
      stButton("add", "导入 MCP", true),
    ) +
    '<p class="helper">仅在正式会话和机器人中启用。只读工作区禁用 MCP。外部进程独立于工作区沙箱，请确认命令、参数与服务来源可信。测试会重置工具授权。</p>';
  pollRequests(byId("requests")).catch(() => {});
  bindStudio(root, async (action, i) => {
    if (action === "add") {
      stDialog(
        "导入 MCP 配置",
        `<p class="helper">支持 Stdio 的 command、args、env 和 Streamable HTTP 的 url、headers。测试会立即启动本地命令或连接远端，凭据保存在本机。</p>
      <label class="field">配置 JSON<textarea name="json" rows="10" placeholder='{"mcpServers":{"example":{"url":"http://127.0.0.1:3000/mcp"}}}'></textarea></label>
      ${stButton("test", "测试并保存", true)}`,
        async (_, b) => {
          const entries = Object.entries(JSON.parse(b.json).mcpServers || {});
          if (!entries.length) throw new Error("需要 mcpServers 对象");
          if (!confirm("确认信任并运行这些服务？同名服务将被替换并重置授权。")) return;
          for (const [name, config] of entries) await studio("server", { action: "test", name, config });
          return true;
        },
      );
      return;
    }
    const server = servers[i];
    if (!server) return;
    const item = root.querySelectorAll(".st-server")[i];
    if (action !== "allow" && !confirm("确认操作并移除原授权？")) return;
    const allowed = [...item.querySelectorAll("[data-tool]:checked")].map((el) => server.tools[el.dataset.tool].name);
    await studio("server", { action, name: server.name, allowed, ask: item.querySelector(".ask").checked });
    await loadPage();
  });
}
