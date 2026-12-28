/** 定时任务表单和时间线。Web 投递会话仅在新建时选择，IM 计划永远沿用原目标。 */
let taskTargets = [],
  taskView = "all",
  taskChannel = "";
const taskApi = (action, job, body) =>
  studio("tasks", {
    action,
    ...(job ? { id: job.id, updatedAt: job.updatedAt } : {}),
    ...body,
  });
const taskOriginal = (job) => taskTargets.find((target) => target.id === job.delivery.chatId);
const taskLost = (job) => job.delivery.channel === "web" && !taskOriginal(job);
const taskDestination = (job) => {
  const { channel, chatId } = job.delivery;
  if (channel === "web") return taskOriginal(job)?.title || "会话已删除";
  return names[channel] || channel;
};
function taskBlocked(job) {
  if (taskLost(job)) return "会话已删除";
  if (!runtime.scheduler) return "调度器未启动";
  if (runtime.channels.some((c) => c.id === job.delivery.channel && !c.enabled)) return "渠道暂停";
  return "";
}
function jobsPage(targets) {
  taskTargets = targets;
  const enabled = visibleJobs.filter((job) => job.enabled).length;
  const root = document.createElement("div");
  root.className = "task-center";
  content.replaceChildren(root);

  function render() {
    const jobs = visibleJobs.filter(
      (job) =>
        (taskView === "all" || job.enabled === (taskView === "active")) &&
        (!taskChannel || job.delivery.channel === taskChannel),
    );
    const rows = jobs.map((job) => {
      const blocked = taskBlocked(job);
      const expired = job.schedule.kind === "at" && Date.parse(job.schedule.at) <= Date.now() && !job.enabled;
      const id = esc(job.id);
      return `<td class="wide"><strong>${esc(job.name)}</strong><div class="helper">${esc(schedule(job.schedule))}</div></td>
        <td>${logo(job.delivery.channel)}${esc(job.delivery.channel === "web" ? "Web Chat" : taskDestination(job))}
          <div class="helper" title="${esc(job.delivery.chatId)}">${esc(job.delivery.channel === "web" ? taskDestination(job) : shortId(job.delivery.chatId))}</div></td>
        <td>${blocked && job.enabled ? badge(blocked, "warn") : job.enabled ? badge("已启用", "good") : badge(expired ? "历史" : "已暂停")}</td>
        <td class="compact">${job.enabled ? esc(date(job.nextRunAt)) : "—"}</td>
        <td><div class="actions">
          <button class="link" data-st="detail:${id}">详情</button>
          ${
            taskLost(job)
              ? ""
              : `<button class="link" data-st="edit:${id}">编辑</button>
          <button class="link" data-st="copy:${id}">复制</button>`
          }
          ${expired || (!job.enabled && taskLost(job)) ? "" : `<button class="link" data-st="${job.enabled ? "pause" : "resume"}:${id}">${job.enabled ? "暂停" : "恢复"}</button>`}
          <button class="link" data-st="run_now:${id}" ${blocked ? `disabled title="${esc(blocked)}"` : ""}>立即运行</button>
        </div></td>`;
    });
    const counts = {
      all: "全部 " + visibleJobs.length,
      active: "已启用 " + enabled,
      history: "暂停与历史 " + (visibleJobs.length - enabled),
    };
    root.innerHTML =
      `<div class="task-nav"><div class="tabs">${Object.entries(counts)
        .map(
          ([key, value]) =>
            `<button type="button" aria-pressed="${taskView === key}" data-st="tab:${key}">${esc(value)}</button>`,
        )
        .join("")}</div>
      <select id="task-channel" aria-label="筛选投递渠道">${options({ "": "全部渠道", web: "Web Chat", ...names }, taskChannel)}</select></div>` +
      (!runtime.scheduler ? '<p class="helper">调度器未启动，任务将在模型启用后按计划执行。</p>' : "") +
      panel(
        "任务列表",
        table(
          ["任务", "投递会话", "状态", "下次执行", "操作"],
          rows,
          visibleJobs.length
            ? "没有匹配的计划，请调整筛选条件。"
            : "使用「新建任务」设置 Web 提醒，或在机器人会话中创建任务。",
          "定时任务",
          "jobs",
        ),
        stButton("create", "新建任务", true),
      );
    byId("task-channel").onchange = (event) => {
      taskChannel = event.target.value;
      render();
      byId("task-channel").focus();
    };
  }
  render();
  bindStudio(root, async (action, id) => {
    if (action === "tab") {
      taskView = id;
      render();
      restoreAction(`[data-st="tab:${id}"]`);
      return;
    }
    if (action === "create") return taskEditor(action);
    const job = visibleJobs.find((j) => j.id === id);
    if (!job) return;
    if (action === "detail") return taskDetail(job);
    if (action === "edit" || action === "copy") return taskEditor(action, job);
    if (action === "run_now" && !(await confirmTaskRun(job))) return;
    await taskApi(action, job);
    await loadPage();
    showFeedback(action === "run_now" ? "已进入执行队列，请在详情中查看进度。" : "任务状态已更新。");
    const next = action === "pause" ? "resume" : action === "resume" ? "pause" : action;
    restoreAction(`[data-st="${next}:${id}"]`);
  });
  if (openTaskId) {
    const job = visibleJobs.find((item) => item.id === openTaskId);
    openTaskId = "";
    if (job) void taskDetail(job);
    else showFeedback("这项任务已移除。", true);
  }
}

function localTaskTime(iso) {
  const value = new Date(iso);
  return new Date(+value - value.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function taskPlan(form) {
  const data = new FormData(form);
  const kind = data.get("kind");
  if (kind === "at") return { kind, at: new Date(data.get("at")).toISOString() };
  if (kind === "every") {
    const first = data.get("first");
    return {
      kind,
      intervalMinutes: Number(data.get("interval")),
      firstRunAt: first ? new Date(first).toISOString() : undefined,
    };
  }
  const timezone = data.get("timezone").trim();
  if (kind === "cron") return { kind, expression: data.get("cron").trim(), timezone };
  const [hour, minute] = data.get("time").split(":");
  return { kind: "cron", expression: `${+minute} ${+hour} * * ${kind === "weekdays" ? "1-5" : "*"}`, timezone };
}
function taskEditor(action, job) {
  let reviewed = "";
  const title = { create: "新建任务", edit: "编辑任务", copy: "复制任务" }[action];
  const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const plan = job?.schedule || { kind: "at" };
  const at = plan.kind === "at" && Date.parse(plan.at) > Date.now() ? plan.at : Date.now() + 3600000;
  const copyName = action === "copy" ? job.name.slice(0, 75) + " · 副本" : job?.name || "";
  const target = job
    ? `<p class="task-delivery">原会话 · ${esc(taskDestination(job))}<br><small>${esc(job.delivery.scope)}</small></p>`
    : stSelect("thread", "投递到 Web Chat", {
        "": "新建同名会话",
        ...Object.fromEntries(taskTargets.map((t) => [t.id, t.title + " · " + t.id.slice(0, 6)])),
      });
  const form = stDialog(
    title,
    `
    <label class="field">任务名称<input required maxlength="80" name="taskName" value="${esc(copyName)}" placeholder="例如，每周项目简报"></label>
    <label class="field">执行指令<textarea required rows="4" maxlength="8000" name="instruction" placeholder="描述需要助手完成的工作，注明数据来源和期望的输出。">${esc(job?.instruction)}</textarea></label>
    ${target}
    ${stSelect("kind", "执行频率", { at: "一次性", daily: "每天", weekdays: "周一至周五", every: "固定间隔", cron: "自定义 Cron" }, plan.kind)}
    <fieldset data-kinds="at">
      <label class="field">执行时间（本地）<input type="datetime-local" required name="at" value="${localTaskTime(at)}"></label>
    </fieldset>
    <fieldset data-kinds="every" class="st-grid">
      <label class="field">间隔分钟数<input required type="number" min="1" max="525600" name="interval" value="${esc(plan.intervalMinutes || 60)}"></label>
      ${stField("first", "首次执行（本地，可选）", plan.firstRunAt ? localTaskTime(plan.firstRunAt) : "", "datetime-local")}
    </fieldset>
    <fieldset data-kinds="daily weekdays">
      <label class="field">执行时刻<input type="time" required name="time" value="09:00"></label>
    </fieldset>
    <fieldset data-kinds="cron">
      <label class="field">Cron 表达式<input required name="cron" maxlength="256" value="${esc(plan.expression || "0 9 * * 1-5")}">
      <span class="helper">五段依次为分钟、小时、日、月、星期。</span></label>
    </fieldset>
    <fieldset data-kinds="daily weekdays cron">
      <label class="field">计划时区<input required name="timezone" value="${esc(plan.timezone || localZone)}" placeholder="Asia/Shanghai"></label>
    </fieldset>
    <label><input type="checkbox" name="enabled" ${action !== "edit" || job.enabled ? "checked" : ""}> 保存后启用</label>
    <div class="task-review" hidden></div>
    <div class="actions">${stButton("review", "核对计划", true)}<button type="button" data-st="save" class="primary" hidden>确认保存</button></div>
    `,
    async (step, data, editor) => {
      if (!editor.reportValidity()) return;
      if (!data.taskName.trim() || !data.instruction.trim()) throw new Error("请填写任务名称和执行指令");
      const snapshot = JSON.stringify(data);
      const schedule = taskPlan(editor);
      if (step === "review") {
        const times = await taskApi("preview", null, { schedule });
        if (snapshot !== JSON.stringify(Object.fromEntries(new FormData(editor)))) return;
        const targetName = job
          ? taskDestination(job) + " · " + job.delivery.scope
          : "Web Chat · " +
            (data.thread
              ? editor.elements.thread.selectedOptions[0].textContent
              : "新建会话「" + data.taskName.trim() + "」");
        const review = editor.querySelector(".task-review");
        review.innerHTML = `<strong>${data.enabled ? "确认按计划投递" : "仅保存，暂不执行"}</strong>
          <p>投递至 ${esc(targetName)}</p>
          <p>预计执行时间 · ${esc(localZone)}<br>${times.map((t) => esc(date(t))).join("<br>")}</p>
          <p class="helper">执行时将使用默认模型和当前可用工具。请确认投递目标和指令内容。</p>`;
        review.hidden = false;
        reviewed = snapshot;
        const save = editor.querySelector('[data-st="save"]');
        save.hidden = false;
        editor.querySelector('[data-st="review"]').hidden = true;
        save.scrollIntoView({ block: "nearest" });
        save.focus({ preventScroll: true });
        return;
      }
      if (snapshot !== reviewed || editor.querySelector(".task-review").hidden) return;
      const payload = { name: data.taskName, instruction: data.instruction, enabled: !!data.enabled, schedule };
      if (data.thread) payload.threadId = data.thread;
      await taskApi(action, job, payload);
      taskView = "all";
      taskChannel = "";
      return true;
    },
  );
  form.classList.add("task-edit");
  const reset = () => {
    reviewed = "";
    for (const block of form.querySelectorAll("[data-kinds]")) {
      block.hidden = block.disabled = !block.dataset.kinds.split(" ").includes(form.elements.kind.value);
    }
    form.querySelector(".task-review").hidden = true;
    form.querySelector('[data-st="save"]').hidden = true;
    form.querySelector('[data-st="review"]').hidden = false;
  };
  form.oninput = reset;
  form.onchange = reset;
  reset();
}

function confirmTaskRun(job, retry = false) {
  const dialog = byId("run-confirm");
  byId("run-title").textContent = retry ? "重试这次失败的任务？" : "立即运行任务？";
  dialog.querySelector('[value="run"]').textContent = retry ? "确认重试" : "运行任务";
  const effect = retry
    ? "会使用当前指令重新执行，可能重复此前已完成的操作。不会改变启停状态或下次执行时间。"
    : job.schedule.kind === "at"
      ? "会立即执行并结束这项一次性计划。"
      : "会启用任务并从现在开始重新计算下一次执行时间。";
  byId("run-description").textContent =
    `「${job.name}」将发送到 ${taskDestination(job)}（${job.delivery.scope}）。${effect}`;
  dialog.returnValue = "cancel";
  dialog.showModal();
  byId("run-title").focus();
  return new Promise((resolve) =>
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "run"), { once: true }),
  );
}

function taskRunRow(job, run, busy) {
  const blocked = taskBlocked(job);
  const elapsed = run.completedAt && duration(Date.parse(run.completedAt) - Date.parse(run.startedAt));
  return `<li>
    <div class="actions">${stateBadge(run.status)} <strong>${esc(date(run.startedAt))}</strong>
      ${elapsed ? `<span class="helper">${esc(elapsed)}</span>` : ""}
      ${run.retryOf ? badge("重试") : ""}
      ${run.status === "failed" ? (run.retried ? badge("已重试") : busy || blocked ? "" : stButton("retry:" + run.id, "重试")) : ""}
    </div>
    <div class="helper">计划时间 ${esc(date(run.scheduledAt))} · 投递 ${esc(run.deliveries)} 条${run.contextAttached ? " · 已追加至会话上下文" : ""}</div>
    <div class="helper">运行 ID　<code>${esc(run.id)}</code></div>
    ${run.retryOf ? `<div class="helper">原记录　<code>${esc(run.retryOf)}</code></div>` : ""}
    ${run.error ? `<p>${esc(run.error)}</p>` : ""}
    </li>`;
}

async function taskDetail(job) {
  const dialog = byId("job-detail"),
    outlet = byId("job-content");
  byId("job-title").textContent = job.name;
  const blocked = taskBlocked(job);
  outlet.innerHTML = `<div class="actions">
    ${!job.enabled ? badge("已停用") : badge("已启用", "good")} ${blocked ? badge(blocked, "warn") : ""}
    ${job.delivery.channel === "web" && !taskLost(job) ? stButton("thread", "打开会话") : ""}
    </div>
    <div class="details">
      <span>投递目标</span><strong>${esc(taskDestination(job))}</strong>
      <span>会话 ID</span><code>${esc(job.delivery.chatId)}</code>
      <span>会话范围</span><code>${esc(job.delivery.scope)}</code>
      <span>创建者</span><code>${esc(job.creatorOpenId)}</code>
      <span>计划</span><span>${esc(schedule(job.schedule))}</span>
      <span>下次执行</span><span>${job.enabled ? esc(date(job.nextRunAt)) : "—"}</span>
    </div>
    <pre>${esc(job.instruction)}</pre>
    <div class="task-history-heading"><h2>执行历史 · 最近 50 条</h2>${stButton("refresh", "刷新进度")}</div>
    <div class="st-feedback" role="status"></div>
    <div class="task-history">正在加载…</div>`;
  if (!dialog.open) dialog.showModal();
  const list = outlet.querySelector(".task-history");
  let serial = 0;
  async function refresh() {
    const version = ++serial;
    const runs = await studio("tasks", { action: "timeline", id: job.id });
    if (version !== serial || !list.isConnected) return;
    const busy = runs.some((run) => run.status === "running" || run.status === "queued");
    list.innerHTML = runs.length
      ? `<ol>${runs.map((run) => taskRunRow(job, run, busy)).join("")}</ol>`
      : stEmpty("暂时没有执行记录。");
  }
  bindStudio(outlet, async (action, id) => {
    if (action === "thread") {
      dialog.close();
      return goChat("", job.delivery.chatId);
    }
    if (action === "retry") {
      if (!(await confirmTaskRun(job, true))) return;
      await taskApi("retry", job, { runId: id });
    }
    await refresh();
  });
  try {
    await refresh();
  } catch (error) {
    list.textContent = error.message;
  }
}
