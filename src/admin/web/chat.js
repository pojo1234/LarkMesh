/** Web Chat 仅保留当前标签页中的文本和调试摘要。文件内容不写入浏览器存储。 */
const chatKey = "larkmesh.debug.v1";
let chatController;
let chatViewport;
let chatThreads = [];
try {
  const stored = JSON.parse(sessionStorage.getItem(chatKey) || "[]");
  if (Array.isArray(stored)) chatThreads = stored;
} catch { /* 存储不可用时使用内存 */ }

function leaveChat() {
  chatViewport?.abort();
  chatController?.abort();
  chatController = undefined;
  document.body.classList.remove("chat-page");
}
function persistChat() {
  try { sessionStorage.setItem(chatKey, JSON.stringify(chatThreads)); }
  catch { showFeedback("无法保存到标签页，刷新可能丢失当前对话。", true); }
}
function newThread() {
  return { turns: [] };
}

/** 逐行解码跨网络分块的 UTF-8，只有 done 标记代表一次完整回答。 */
async function streamReply(payload, signal, receive) {
  const res = await fetch("/admin/api/chat", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal,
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
  return esc(text).replace(/```[^\n`]*\n([\s\S]*?)```|`([^`\n]+)`|\*\*([^*\n]+)\*\*/g,
    (_, block, code, bold) => block != null ? `<pre>${block}</pre>` : code ? `<code>${code}</code>` : `<b>${bold}</b>`);
}

function showChat(status, skills) {
  document.body.classList.add("chat-page");
  const { model, agentName } = status;
  const examples = [
    ["sparkles", "测试助手", "请用三句话介绍你的能力和当前调试环境的限制。"],
    ["brain", "检索记忆", "请调用 memory_search 检索共享记忆，关键词为："],
    ["calendar-clock", "模拟任务", "请用 schedule_preview 模拟每个工作日北京时间 18 点发送日报，列出接下来三次执行时间。"],
  ];
  const welcome = `<div class="welcome"><div class="avatar">${icon("bot")}</div>
    <h2>${esc(agentName)}，准备就绪</h2><p>发送一条消息，或选择下方场景开始调试。</p>
    <div>${examples.map(([symbol, label], i) => `<button data-example="${i}">${icon(symbol)}${label}</button>`).join("")}</div></div>`;
  content.innerHTML = `<section class="chat-shell panel">
    <div class="chat-head">
      <button id="history" aria-label="历史对话" title="历史对话">${icon("history")}</button>
      <strong id="thread-title"></strong>
      <button id="create-thread">${icon("plus")}新建对话</button>
      <button id="inspect" aria-label="调试详情" aria-pressed="true" title="调试详情">${icon("activity")}</button>
    </div>
    <div class="chat-body">
      <div class="thread">
        <div id="transcript" role="log" aria-label="对话消息"></div>
        ${model.enabled ? `<form id="composer">
          <div id="attachment"></div>
          <textarea id="question" maxlength="16000" rows="2" aria-label="输入消息" placeholder="输入消息，Enter 发送，Shift + Enter 换行"></textarea>
          <div class="compose-actions">
            <input type="file" id="upload" hidden accept=".png,.jpg,.jpeg,.pdf,.txt,.md,.csv,.json,.log,.xml,.yaml,.yml">
            <button type="button" id="attach" title="图片、PDF 最多 5 MB，文本最多 64 KB" aria-label="添加附件">${icon("paperclip")}</button>
            <select id="skill" aria-label="选择 Skill"><option value="">选择 Skill</option>${skills.map(skill => `<option value="${esc(skill.name)}">${esc(skill.name)}</option>`).join("")}</select>
            <button class="primary" type="submit" id="send" aria-label="发送消息" title="发送消息">${icon("arrow-up")}</button>
          </div>
        </form>` : '<p class="disabled-model">模型未启用，请先前往 <a class="edit-model" href="#services">服务配置</a> 启用模型并重启服务。</p>'}
      </div>
      <aside class="inspector">
        <h2>${icon("activity")}调试详情</h2>
        <dl><dt>当前模型</dt><dd>${esc(model.enabled ? model.modelId || model.provider : "未启用")}</dd>
        <dt>视觉能力</dt><dd>${model.vision ? "已启用" : "未启用"}</dd>
        <dt>可用 Skill</dt><dd>${skills.length} 个</dd></dl>
        <div id="trace"></div>
        <p class="helper">仅检索记忆、预览计划，不执行命令或投递任务。历史仅保留在本标签页，使用最近 10 轮文本。附件仅本轮有效。</p>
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
  let thread = chatThreads[0] || newThread();

  function inspect(turn) {
    trace.innerHTML = `<h3>本轮执行</h3>${turn ? `<dl>
      <dt>状态</dt><dd>${esc(turn.state)}</dd><dt>耗时</dt><dd>${esc(duration(turn.ms))}</dd>
      <dt>Token</dt><dd>${turn.tokens == null ? "—" : esc(turn.tokens)}</dd>
      ${turn.skill ? `<dt>Skill</dt><dd>${esc(turn.skill)}</dd>` : ""}</dl>
      ${turn.tools.map(tool => `<div class="tool-event"><strong>${esc(tool.name)}</strong>
        <div>${tool.failed == null ? turn.state === "生成中" ? "执行中" : "已中断" : tool.failed ? "失败" : "完成"} · ${esc(duration(tool.elapsed))}</div>
        ${tool.hits == null ? "" : `命中 ${esc(tool.hits)} 条记忆`}
        ${tool.preview ? `<div>计划预览（本地时间）<br>${tool.preview.map(v => esc(date(v))).join("<br>")}</div>` : ""}</div>`).join("")}` : '<p class="helper">发送消息后显示工具调用、耗时和 Token 用量。</p>'}`;
  }
  const turnHtml = (turn, i) => `<div class="ask">${turn.file ? `<small>${icon("paperclip")}${esc(turn.file)}</small>` : ""}${esc(turn.question)}</div>
    <article class="reply"><span class="avatar">${icon("bot")}</span>
      <div><strong>${esc(agentName)}</strong><div class="answer">${formatReply(turn.answer)}</div>
      <button class="turn-info" data-turn="${i}">${icon("activity")}${esc(turn.state)} · ${esc(duration(turn.ms))} · ${turn.tools.length} 次工具调用</button></div></article>`;
  function renderThread() {
    byId("thread-title").textContent = thread.turns[0]?.question || "新对话";
    log.innerHTML = thread.turns.length ? thread.turns.map(turnHtml).join("") : model.enabled ? welcome : "";
    log.scrollTop = log.scrollHeight;
    inspect(thread.turns.at(-1));
  }
  function toggleInspector(open) {
    shell.classList.toggle("inspecting", open);
    byId("inspect").setAttribute("aria-pressed", String(open));
  }
  const wide = matchMedia("(min-width: 1041px)");
  toggleInspector(wide.matches);
  chatViewport = new AbortController();
  wide.addEventListener("change", () => toggleInspector(wide.matches), { signal: chatViewport.signal });
  byId("inspect").onclick = () => toggleInspector(!shell.classList.contains("inspecting"));
  log.onclick = event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.example != null) {
      question.value = examples[button.dataset.example][2];
      question.focus();
    } else if (button.dataset.turn != null) {
      inspect(thread.turns[button.dataset.turn]);
      toggleInspector(true);
    }
  };
  function switchThread(next) {
    thread = next;
    if (question) {
      byId("composer").reset();
      byId("attachment").replaceChildren();
      question.focus();
    }
    renderThread();
  }
  byId("create-thread").onclick = () => switchThread(newThread());
  function listThreads() {
    byId("thread-list").innerHTML = chatThreads.map((item, i) => `<div>
      <button data-open="${i}">${esc(item.turns[0].question)}<small>${item.turns.length} 轮</small></button>
      <button data-remove="${i}" aria-label="删除对话">${icon("trash-2")}</button></div>`).join("") || '<p class="empty">暂无历史对话</p>';
  }
  byId("history").onclick = () => { listThreads(); history.showModal(); };
  byId("thread-list").onclick = event => {
    const button = event.target.closest("button");
    if (!button) return;
    if (button.dataset.open != null) {
      history.close();
      switchThread(chatThreads[button.dataset.open]);
    } else if (button.dataset.remove != null && confirm("删除这段调试对话？")) {
      const [removed] = chatThreads.splice(Number(button.dataset.remove), 1);
      if (thread === removed) switchThread(newThread());
      persistChat();
      listThreads();
    }
  };
  renderThread();
  if (!model.enabled) return;
  byId("attach").onclick = () => upload.click();
  upload.onchange = () => {
    const file = upload.files[0];
    const attachment = byId("attachment");
    attachment.replaceChildren();
    if (!file) return;
    const visual = /\.(png|jpe?g|pdf)$/i.test(file.name);
    if ((visual && !model.vision) || !file.size || file.size > (visual ? 5242880 : 64000)) {
      showFeedback(visual && !model.vision ? "当前模型未启用视觉能力" : "请选择非空文件，图片和 PDF 最多 5 MB，文本最多 64 KB。", true);
      upload.value = "";
      return;
    }
    showFeedback();
    attachment.innerHTML = `<button type="button" title="移除附件">${esc(file.name)} ${icon("x")}</button>`;
    attachment.firstChild.onclick = () => { upload.value = ""; attachment.replaceChildren(); };
  };
  question.onkeydown = event => {
    if (!event.isComposing && event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!chatController) byId("composer").requestSubmit();
    }
  };
  function busy(active) {
    for (const control of [byId("history"), byId("create-thread"), skill, byId("attach"), question, byId("refresh")]) control.disabled = active;
    submit.innerHTML = icon(active ? "square" : "arrow-up");
    submit.title = active ? "停止生成" : "发送消息";
    submit.setAttribute("aria-label", submit.title);
  }
  byId("composer").onsubmit = async event => {
    event.preventDefault();
    if (chatController) { chatController.abort(); return; }
    const file = upload.files[0];
    const message = question.value.trim();
    if (!file && !message) { question.focus(); return; }
    const prompt = (skill.value ? `/skill:${skill.value} ` : "") + (message || "请分析附件。");
    if (prompt.length > 16000) { showFeedback("消息过长，请缩短后发送。", true); return; }
    showFeedback();
    const history = thread.turns.filter(t => t.state === "完成").slice(-10)
      .map(t => ({ question: t.question, answer: t.answer.slice(0, 64000) }));
    const command = prompt.match(/^\/skill:([^\s]+)/);
    if (command && !skills.some(item => item.name === command[1])) {
      showFeedback("未找到指定的 Skill，请从列表选择。", true);
      return;
    }
    const turn = { question: prompt, skill: command?.[1], file: file?.name, answer: "", state: "生成中", ms: 0, tools: [] };
    thread.turns.push(turn);
    chatThreads = [thread, ...chatThreads.filter(t => t !== thread)];
    const controller = chatController = new AbortController();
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
      await streamReply(payload, controller.signal, data => {
        const follow = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
        if (data.type === "tool") {
          const existing = turn.tools.find(t => t.id === data.id);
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
