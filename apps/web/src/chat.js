/** 正式会话由服务端管理。调试摘要仅在当前标签页保存。 */
let activeWebId = "";
const chatKey = "dofinch.debug.v1";
let chatController;
let chatViewport;
let debugThreads = [];
try {
  const stored = JSON.parse(sessionStorage.getItem(chatKey) ?? sessionStorage.getItem("larkmesh.debug.v1") ?? "[]");
  if (Array.isArray(stored)) debugThreads = stored;
} catch {
  /* 存储不可用时使用内存 */
}

function leaveChat() {
  chatViewport?.abort();
  chatController?.abort();
  chatController = undefined;
  document.body.classList.remove("chat-page");
}
function saveDebug(chatThreads) {
  debugThreads = chatThreads;
  try {
    sessionStorage.setItem(chatKey, JSON.stringify(chatThreads));
  } catch {
    showFeedback("无法保存到标签页，刷新可能丢失当前对话。", true);
  }
}
function newThread() {
  return { turns: [] };
}

/** 逐行解码跨网络分块的 UTF-8，只有 done 标记代表一次完整回答。 */
async function streamReply(payload, signal, receive) {
  const res = await fetch(payload.id ? "/admin/api/studio/send" : "/admin/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  if (!res.ok) throw new Error((await res.json()).error || "请求失败");
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    const lines = (pending + value).split("\n");
    pending = lines.pop();
    for (const line of lines) {
      const event = JSON.parse(line);
      if (event.type === "error") throw new Error(event.text);
      receive(event);
      if (event.type === "done") return;
    }
  }
  throw new Error("连接已中断，请重新发送。");
}
function encodeAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, data: reader.result.split(",")[1] });
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.readAsDataURL(file);
  });
}

// 只对转义后的文本标记代码和加粗，模型输出不能注入 HTML。
function formatReply(text) {
  return esc(text).replace(/```[^\n`]*\n([\s\S]*?)```|`([^`\n]+)`|\*\*([^*\n]+)\*\*/g, (_, block, code, bold) =>
    block != null ? `<pre>${block}</pre>` : code ? `<code>${code}</code>` : `<b>${bold}</b>`,
  );
}

function showChat(status, skills, formal) {
  let chatThreads = formal?.threads ?? debugThreads;
  const persistChat = () => {
    if (!formal) saveDebug(chatThreads);
  };
  document.body.classList.add("chat-page");
  const { model, agentName } = status;
  const examples = formal
    ? [
        ["sparkles", "整理文件", "列出工作区里的项目和最近的产物，先给我整理建议。"],
        ["brain", "检索记忆", "请检索与以下主题有关的记忆："],
        ["calendar-clock", "创建提醒", "请帮我设置定时提醒，内容和时间是："],
      ]
    : [
        ["sparkles", "测试助手", "请用三句话介绍你的能力和当前调试环境的限制。"],
        ["brain", "检索记忆", "请调用 memory_search 检索共享记忆，关键词为："],
        [
          "calendar-clock",
          "模拟任务",
          "请用 schedule_preview 模拟每个工作日北京时间 18 点发送日报，列出接下来三次执行时间。",
        ],
      ];
  const welcome = `<div class="welcome"><img class="avatar" src="/admin/dofinch.svg" alt="">
    <h2>${formal ? "你好，我是" + esc(agentName) : "对话调试"}</h2>
    <p>${formal ? "今天想让我帮你做什么？" : "在这里试用当前模型，不会向渠道发送消息。"}</p>
    <div>${examples.map(([symbol, label], i) => `<button data-example="${i}">${icon(symbol)}${label}</button>`).join("")}</div></div>`;
  const firstRun = `<div class="welcome">
    <img class="avatar" src="/admin/dofinch.svg" alt="">
    <h2>让工作更轻松。</h2><p lang="en">Your open-source AI assistant that gets things done.</p>
    <div><a href="#services" class="edit-model">${icon("plus")}连接模型</a></div>
  </div>`;
  content.innerHTML = `<section class="chat-shell panel">
    <div class="chat-head">
      <button id="history" aria-label="历史对话" title="历史对话">${icon("history")}</button>
      <strong id="thread-title"></strong>
      <button id="create-thread">${icon("plus")}新建对话</button>
      <button id="inspect" aria-label="${formal ? "执行详情" : "调试详情"}" aria-pressed="true" title="${formal ? "执行详情" : "调试详情"}">${icon("activity")}</button>
    </div>
    <div class="chat-body">
      <div class="thread">
        <div id="transcript" role="log" aria-label="对话消息"></div>
        ${
          model.enabled
            ? `<form id="composer">
          ${formal ? '<div id="requests"></div><div id="run-note" role="status"></div>' : ""}
          <div id="attachment"></div>
          <textarea id="question" maxlength="16000" rows="2" aria-label="输入消息" placeholder="输入消息，Enter 发送，Shift + Enter 换行"></textarea>
          <div class="compose-actions">
            <input type="file" id="upload" hidden accept=".png,.jpg,.jpeg,.pdf,.txt,.md,.csv,.json,.log,.xml,.yaml,.yml">
            <button type="button" id="attach" title="图片、PDF 最多 5 MB，文本最多 64 KB" aria-label="添加附件">${icon("paperclip")}</button>
            ${formal ? `<select id="profile" aria-label="本轮模型"><option value="">默认模型</option>${formal.profiles.map((p) => `<option value="${esc(p.id)}">${esc(p.modelId)}</option>`).join("")}</select>` : ""}
            <select id="skill" aria-label="选择 Skill"><option value="">选择 Skill</option>${skills.map((skill) => `<option value="${esc(skill.name)}">${esc(skill.name)}</option>`).join("")}</select>
            <button class="primary" type="submit" id="send" aria-label="发送消息" title="发送消息">${icon("arrow-up")}</button>
          </div>
        </form>`
            : '<p class="disabled-model">还没有启用模型。前往 <a class="edit-model" href="#services">服务配置</a> 添加或启用模型后，即可发送消息。</p>'
        }
      </div>
      <aside class="inspector">
        <h2>${icon("activity")}${formal ? "执行详情" : "调试详情"}</h2>
        <dl><dt>当前模型</dt><dd>${esc(model.enabled ? model.modelId || model.provider : "未启用")}</dd>
        <dt>视觉能力</dt><dd>${model.vision ? "已启用" : "未启用"}</dd>
        <dt>可用 Skill</dt><dd>${skills.length} 个</dd></dl>
        <div id="trace"></div>
        <p class="helper">${formal ? "任务在本机后台执行。切换会话、刷新或关闭窗口都可继续，退出服务会中断任务。" : "仅检索记忆、预览计划，不执行命令或投递任务。历史仅保留在本标签页，使用最近 10 轮文本。附件仅本轮有效。"} </p>
      </aside>
    </div>
  </section>
  <dialog id="histories" aria-label="历史对话">
    <div class="dialog-head"><h2>历史对话</h2><form method="dialog"><button>关闭</button></form></div>
    <div id="thread-list"></div>
  </dialog>`;
  const log = byId("transcript");
  const trace = byId("trace");
  const history = byId("histories");
  const question = byId("question");
  const upload = byId("upload");
  const skill = byId("skill");
  const submit = byId("send");
  const shell = content.querySelector(".chat-shell");
  const chosen = formal && (openThread || activeWebId);
  let thread = (chosen ? chatThreads.find((t) => t.id === chosen) : chatThreads[0]) || newThread();
  if (formal && openThread && openThread !== "new" && !thread.id) showFeedback("这段会话已移除。", true);
  if (formal) activeWebId = thread.id || "new";
  const running = (t) => ["生成中", "停止中"].includes(t?.turns.at(-1)?.state);
  const opening = new Set();
  let revision = 0;
  openThread = "";
  if (formal && question) {
    pollRequests(byId("requests"), true).catch(() => {});
    byId("profile").onchange = () => {
      const selected = formal.profiles.find((p) => p.id === byId("profile").value) || status.model;
      shell.querySelector(".inspector dd").textContent = selected.modelId;
      shell.querySelectorAll(".inspector dd")[1].textContent = selected.vision ? "已启用" : "未启用";
    };
  }

  function inspect(turn) {
    trace.innerHTML = `<h3>本轮执行</h3>${
      turn
        ? `<dl>
      <dt>状态</dt><dd>${esc(turn.state)}</dd><dt>耗时</dt><dd>${esc(duration(turn.ms))}</dd>
      <dt>Token</dt><dd>${turn.tokens == null ? "—" : esc(turn.tokens)}</dd>
      ${turn.skill ? `<dt>Skill</dt><dd>${esc(turn.skill)}</dd>` : ""}</dl>
      ${turn.tools
        .map(
          (tool) => `<div class="tool-event"><strong>${esc(tool.name)}</strong>
        <div>${tool.failed == null ? (turn.state === "生成中" ? "执行中" : "已中断") : tool.failed ? "失败" : "完成"} · ${esc(duration(tool.elapsed))}</div>
        ${tool.hits == null ? "" : `命中 ${esc(tool.hits)} 条记忆`}
        ${tool.preview ? `<div>计划预览（本地时间）<br>${tool.preview.map((v) => esc(date(v))).join("<br>")}</div>` : ""}</div>`,
        )
        .join("")}`
        : '<p class="helper">发送消息后显示工具调用、耗时和 Token 用量。</p>'
    }`;
  }
  const turnHtml = (
    turn,
    i,
  ) => `<div class="ask">${turn.file ? `<small>${icon("paperclip")}${esc(turn.file)}</small>` : ""}${esc(turn.question)}</div>
    <article class="reply"><img class="avatar" src="/admin/dofinch.svg" alt="">
      <div><strong>${esc(agentName)}</strong><div class="answer">${formatReply(turn.answer)}</div>
      ${turn.error ? `<div class="chat-error">${esc(turn.error)}</div>` : ""}
      <div class="reply-actions"><button class="turn-info" data-turn="${i}">${icon("activity")}${esc(turn.state)} · ${esc(duration(turn.ms))} · ${turn.tools.length} 次工具调用</button>
      <button class="turn-info" data-copy="${i}">复制回答</button>
      ${model.enabled ? `<button class="turn-info" data-edit="${i}">重新编辑</button>` : ""}</div></div></article>`;
  function renderThread() {
    byId("thread-title").textContent = thread.title || thread.turns[0]?.question || "新对话";
    log.innerHTML = thread.turns.length ? thread.turns.map(turnHtml).join("") : model.enabled ? welcome : firstRun;
    log.scrollTop = log.scrollHeight;
    inspect(thread.turns.at(-1));
    if (formal && submit) busy(running(thread));
  }
  function toggleInspector(open) {
    shell.classList.toggle("inspecting", open);
    byId("inspect").setAttribute("aria-pressed", String(open));
  }
  const wide = matchMedia("(min-width: 1041px)");
  toggleInspector(wide.matches && (!formal || thread.turns.length > 0));
  chatViewport = new AbortController();
  wide.addEventListener("change", () => toggleInspector(wide.matches && (!formal || thread.turns.length > 0)), { signal: chatViewport.signal });
  byId("inspect").onclick = () => toggleInspector(!shell.classList.contains("inspecting"));
  log.onclick = async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.copy != null) {
      try {
        await navigator.clipboard.writeText(thread.turns[button.dataset.copy].answer);
        showFeedback("已复制回答");
      } catch {
        showFeedback("复制失败，请手动选择回答文本。", true);
      }
    } else if (button.dataset.edit != null) {
      if (question.disabled) return showFeedback("可在本轮结束后重新编辑。");
      const old = thread.turns[button.dataset.edit];
      if (question.value && !confirm("覆盖输入框里未发送的内容？")) return;
      question.value = old.question;
      skill.value = "";
      if (old.file) showFeedback("如需一并发送原附件，请重新添加。");
      question.focus();
    } else if (button.dataset.example != null) {
      question.value = examples[button.dataset.example][2];
      question.focus();
    } else if (button.dataset.turn != null) {
      inspect(thread.turns[button.dataset.turn]);
      toggleInspector(true);
    }
  };
  function switchThread(next) {
    thread = next;
    revision++;
    if (formal) activeWebId = thread.id || "new";
    if (question) {
      byId("composer").reset();
      if (formal) byId("profile").onchange();
      byId("attachment").replaceChildren();
      question.focus();
    }
    renderThread();
  }
  byId("create-thread").onclick = () => switchThread(newThread());
  function listThreads() {
    byId("thread-list").innerHTML =
      chatThreads
        .map(
          (item, i) => `<div>
      <button data-open="${i}">${esc((item.pinned ? "★ " : "") + (item.title || item.turns[0]?.question || "新对话"))}<small>${running(item) ? "执行中 · " : ""}${item.turns.length} 轮</small></button>
      ${formal ? `<button data-pin="${i}">${item.pinned ? "取消置顶" : "置顶"}</button><button data-rename="${i}">改名</button>` : ""}
      <button data-remove="${i}" aria-label="删除对话">${icon("trash-2")}</button></div>`,
        )
        .join("") || '<p class="empty">暂无历史对话</p>';
  }
  byId("history").onclick = async () => {
    if (formal) {
      try {
        const snapshot = await studio("threads");
        if (!shell.isConnected) return;
        chatThreads = snapshot.threads.map((t) => (t.id === thread.id ? thread : t));
      } catch (e) {
        showFeedback(e.message, true);
        return;
      }
    }
    listThreads();
    history.showModal();
  };
  byId("thread-list").onclick = async (event) => {
    const button = event.target.closest("button");
    if (!button) return;
    if (formal && button.dataset.open == null) {
      const item = chatThreads[button.dataset.rename ?? button.dataset.pin ?? button.dataset.remove];
      const action = button.dataset.rename != null ? "rename" : button.dataset.pin != null ? "pin" : "delete";
      const title =
        action === "rename" ? prompt("会话名称", item.title || item.turns[0]?.question || "新对话")?.trim() : "";
      if (
        (action === "rename" && !title) ||
        (action === "delete" && !confirm("从历史移除并重置会话？已有 Pi 日志保留，关联定时任务将停止投递。"))
      )
        return;
      try {
        await studio("thread", { id: item.id, action, title });
      } catch (e) {
        alert(e.message);
        return;
      }
      if (action === "rename") item.title = title;
      if (action === "pin") item.pinned = !item.pinned;
      if (action !== "delete") {
        listThreads();
        renderThread();
        return;
      }
    }
    if (button.dataset.open != null) {
      history.close();
      switchThread(chatThreads[button.dataset.open]);
    } else if (button.dataset.remove != null && (formal || confirm("删除这段调试对话？"))) {
      const [removed] = chatThreads.splice(Number(button.dataset.remove), 1);
      if (thread === removed) switchThread(newThread());
      persistChat();
      listThreads();
    }
  };
  async function refreshProgress() {
    if (!shell.isConnected || !thread.id || opening.has(thread)) return;
    const target = thread,
      version = ++revision,
      last = target.turns.at(-1);
    const data = await studio("progress", { id: target.id, count: target.turns.length, updated: target.updated });
    if (!shell.isConnected || version !== revision || target !== thread) return;
    if (data.missing) {
      chatThreads = chatThreads.filter((t) => t !== target);
      switchThread(newThread());
      showFeedback("这段会话已移除。", true);
      return;
    }
    if (data.unchanged) return;
    const oldCount = target.turns.length;
    const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const top = log.scrollTop;
    target.turns.splice(data.offset, Infinity, ...data.turns);
    Object.assign(target, { updated: data.updated, title: data.title, pinned: data.pinned });
    if (
      oldCount === target.turns.length &&
      last?.runId &&
      last.runId === target.turns.at(-1)?.runId &&
      running({ turns: [last] })
    ) {
      const current = target.turns.at(-1);
      const reply = log.lastElementChild;
      if (reply?.matches(".reply")) {
        const cell = reply.querySelector(".answer");
        if (current.answer !== last.answer || current.state !== last.state)
          cell.innerHTML = formatReply(current.answer);
        reply.querySelector("[data-turn]").textContent =
          `${current.state} · ${duration(current.ms)} · ${current.tools.length} 次工具调用`;
        if (current.error && !reply.querySelector(".chat-error")) {
          const error = document.createElement("div");
          error.className = "chat-error";
          error.textContent = current.error;
          cell.after(error);
        }
        inspect(current);
        if (submit) busy(running(target));
      } else renderThread();
    } else renderThread();
    log.scrollTop = follow || oldCount === 0 ? log.scrollHeight : top;
  }
  async function watchProgress() {
    if (!shell.isConnected) return;
    try {
      if (!document.hidden) await refreshProgress();
    } catch {
      if (shell.isConnected && submit) byId("run-note").textContent = "暂时无法同步进度，正在重连…";
    }
    if (shell.isConnected) setTimeout(watchProgress, running(thread) ? 420 : 2100);
  }
  renderThread();
  if (formal) void watchProgress();
  if (!model.enabled) return;
  if (chatDraft) {
    question.value = chatDraft;
    chatDraft = "";
    question.focus();
  }
  byId("attach").onclick = () => upload.click();
  upload.onchange = () => {
    const file = upload.files[0];
    const attachment = byId("attachment");
    attachment.replaceChildren();
    if (!file) return;
    const vision = formal?.profiles.find((p) => p.id === byId("profile").value)?.vision ?? model.vision;
    const visual = /\.(png|jpe?g|pdf)$/i.test(file.name);
    if ((visual && !vision) || !file.size || file.size > (visual ? 5242880 : 64000)) {
      showFeedback(
        visual && !vision ? "当前模型未启用视觉能力" : "请选择非空文件，图片和 PDF 最多 5 MB，文本最多 64 KB。",
        true,
      );
      upload.value = "";
      return;
    }
    showFeedback();
    attachment.innerHTML = `<button type="button" title="移除附件">${esc(file.name)} ${icon("x")}</button>`;
    attachment.firstChild.onclick = () => {
      upload.value = "";
      attachment.replaceChildren();
    };
  };
  const composer = byId("composer");
  function addFiles(files) {
    if (question.disabled || !files?.length) return;
    if (files.length > 1) return showFeedback("每次可添加一个附件。", true);
    const transfer = new DataTransfer();
    transfer.items.add(files[0]);
    upload.files = transfer.files;
    upload.onchange();
  }
  question.onpaste = (e) => {
    if (e.clipboardData?.files.length) {
      e.preventDefault();
      addFiles(e.clipboardData.files);
    }
  };
  shell.ondragover = (e) => {
    e.preventDefault();
    if (!question.disabled) composer.classList.add("drop-target");
  };
  shell.ondragleave = (e) => {
    if (!shell.contains(e.relatedTarget)) composer.classList.remove("drop-target");
  };
  shell.ondrop = (e) => {
    e.preventDefault();
    composer.classList.remove("drop-target");
    addFiles(e.dataTransfer?.files);
  };
  question.onkeydown = (event) => {
    if (!event.isComposing && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!chatController) byId("composer").requestSubmit();
    }
  };
  function busy(active) {
    if (formal) {
      const starting = opening.has(thread);
      const stopping = thread.turns.at(-1)?.state === "停止中";
      byId("profile").disabled = active || starting;
      submit.disabled = starting || stopping;
      byId("run-note").textContent = starting
        ? "正在提交…"
        : stopping
          ? "正在停止…"
          : active
            ? "后台执行中，可切换会话或关闭窗口。"
            : "";
    } else {
      for (const item of [byId("history"), byId("create-thread"), byId("refresh")]) item.disabled = active;
    }
    for (const control of [skill, byId("attach"), question]) control.disabled = active || opening.has(thread);
    submit.innerHTML = icon(active ? "square" : "arrow-up");
    submit.title = active ? "停止生成" : "发送消息";
    submit.setAttribute("aria-label", submit.title);
  }
  byId("composer").onsubmit = async (event) => {
    event.preventDefault();
    if (chatController) {
      chatController.abort();
      return;
    }
    if (formal && running(thread)) {
      const last = thread.turns.at(-1);
      try {
        await studio("cancel", { id: thread.id, runId: last.runId });
        await refreshProgress();
      } catch (e) {
        if (shell.isConnected) showFeedback(e.message, true);
      }
      return;
    }
    if (opening.has(thread)) return;
    const file = upload.files[0];
    const message = question.value.trim();
    if (!file && !message) {
      question.focus();
      return;
    }
    const prompt = (skill.value ? `/skill:${skill.value} ` : "") + (message || "请分析附件。");
    if (prompt.length > 16000) {
      showFeedback("消息过长，请缩短后发送。", true);
      return;
    }
    showFeedback();
    const history = thread.turns
      .filter((t) => t.state === "完成")
      .slice(-10)
      .map((t) => ({ question: t.question, answer: t.answer.slice(0, 64000) }));
    const command = prompt.match(/^\/skill:([^\s]+)/);
    if (command && !skills.some((item) => item.name === command[1])) {
      showFeedback("未找到指定的 Skill，请从列表选择。", true);
      return;
    }
    if (formal) {
      const target = thread,
        id = target.id || crypto.randomUUID(),
        selected = byId("profile").value;
      opening.add(target);
      revision++;
      busy(false);
      try {
        const attachment = file ? await encodeAttachment(file) : undefined;
        await studio("start", { id, model: selected, prompt, file: attachment });
        target.id = id;
        chatThreads = [target, ...chatThreads.filter((t) => t !== target && t.id !== id)];
        if (!shell.isConnected || thread !== target) return;
        activeWebId = id;
        question.value = upload.value = "";
        byId("attachment").replaceChildren();
        opening.delete(target);
        await refreshProgress();
        if (shell.isConnected && thread === target) log.scrollTop = log.scrollHeight;
        window.updateNotifications?.().catch(() => {});
      } catch (e) {
        if (shell.isConnected) showFeedback(e.message, true);
      } finally {
        opening.delete(target);
        if (shell.isConnected && thread === target) busy(running(thread));
      }
      return;
    }
    const turn = {
      question: prompt,
      skill: command?.[1],
      file: file?.name,
      answer: "",
      state: "生成中",
      ms: 0,
      tools: [],
    };
    thread.turns.push(turn);
    chatThreads = [thread, ...chatThreads.filter((t) => t !== thread)];
    const controller = (chatController = new AbortController());
    busy(true);
    question.value = upload.value = "";
    byId("attachment").replaceChildren();
    renderThread();
    const reply = log.lastElementChild;
    const answer = reply.querySelector(".answer");
    const info = reply.querySelector(".turn-info");
    const start = performance.now();
    const tick = () => {
      turn.ms = Math.round(performance.now() - start);
      info.textContent = `${turn.state} · ${duration(turn.ms)} · ${turn.tools.length} 次工具调用`;
      inspect(turn);
    };
    const timer = setInterval(tick, 500);
    try {
      const payload = { prompt, history, file: file ? await encodeAttachment(file) : undefined };
      controller.signal.throwIfAborted();
      await streamReply(payload, controller.signal, (data) => {
        const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
        if (data.type === "tool") {
          const existing = turn.tools.find((t) => t.id === data.id);
          if (existing) Object.assign(existing, data);
          else turn.tools.push(data);
          tick();
        } else {
          if (data.type === "done") {
            turn.state = "完成";
            turn.tokens = data.tokens;
            turn.answer = data.text;
          } else turn.answer += data.text;
          if (data.type === "done") answer.innerHTML = formatReply(turn.answer);
          else answer.textContent = turn.answer;
        }
        if (follow) log.scrollTop = log.scrollHeight;
      });
    } catch (error) {
      turn.state = controller.signal.aborted ? "已停止" : "失败";
      if (!controller.signal.aborted) turn.answer += "\n" + error.message;
      answer.textContent = turn.answer;
    } finally {
      clearInterval(timer);
      tick();
      persistChat();
      if (chatController === controller) {
        chatController = undefined;
        busy(false);
        question.focus();
      }
    }
  };
}
