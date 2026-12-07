import { demoEvents } from "./demo.js";
import { selectSpecReview, specApproved } from "./spec-review.js";
const office = window.OfficeScene;

const $ = (id) => document.getElementById(id);
const roster = {
  pm: "Manager",
  architect: "Architect",
  designer: "Designer",
  "eng-1": "Engineer 1",
  "eng-2": "Engineer 2",
  qa: "Inspector",
  reviewer: "Auditor",
  release: "Distributor",
};
const stages = ["Instructions", "Design", "Develop", "Review", "Launch"];
const lanes = {
  todo: "To do",
  claimed: "In progress",
  review: "In review",
  done: "Done",
  blocked: "Blocked",
};
const stageFor = {
  pm: 0,
  architect: 1,
  designer: 1,
  engineer: 2,
  qa: 3,
  reviewer: 3,
  release: 4,
};
const seen = new Set();
let state,
  source,
  stream,
  tape = [],
  cursor = 0,
  timer,
  speed = 1,
  reconnectTimer,
  pendingAttempt,
  launchError = "",
  loadNumber = 0,
  waitingForRun = false;
const time = (stamp) =>
  new Date(stamp).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
function el(tag, text, cls) {
  const item = document.createElement(tag);
  if (text !== undefined) item.textContent = text;
  if (cls) item.className = cls;
  return item;
}
let askTurns = [];
let askPending = false;
function reset() {
  state = {
    run: "",
    idea: "",
    start: null,
    last: null,
    provider: null,
    usd: null,
    tokens: null,
    tasks: new Map(),
    messages: [],
    tools: [],
    failure: "",
    gates: new Map(),
    ship: null,
    failed: false,
  };
  seen.clear();
  office.reset();
  askTurns = [];
  askPending = false;
  $("ask-history").replaceChildren();
  $("ask-welcome").hidden = false;
  $("ask-input").value = "";
  updateAskComposer();
  $("office-update").textContent = "";
}
function apply(event, eventId) {
  if (
    !event ||
    typeof event.run !== "string" ||
    !event.data ||
    !Number.isFinite(Date.parse(event.ts))
  )
    return;
  if (state.run && state.run !== event.run) reset();
  // SSE reconnects can deliver the same history again.
  const key =
    event.type === "handoff" && event.data.eventId
      ? event.run + "/handoff/" + event.data.eventId
      : eventId || JSON.stringify(event);
  if (seen.has(key)) return;
  seen.add(key);
  const { type, data, ts } = event;
  state.run = event.run;
  state.start ??= Date.parse(ts);
  state.last = Date.parse(ts);
  if (data.idea) state.idea = String(data.idea);
  if (data.provider === "codex" || data.provider === "claude")
    state.provider = data.provider;
  switch (type) {
    case "task":
      if (data.id && Object.hasOwn(lanes, data.status)) {
        const previous = state.tasks.get(data.id);
        state.tasks.set(data.id, data);
        if (
          data.status === "done" &&
          previous?.status !== "done" &&
          roster[data.owner]
        ) {
          const update = {
            ...event,
            agent: data.owner,
            type: "msg",
            data: { text: "Finished: " + (data.title || data.id) },
          };
          state.messages.push(update);
          return update;
        }
      }
      break;
    case "msg":
      state.messages.push(event);
      if (event.agent === "factory" && data.status === "failed") {
        state.failed = true;
        state.failure = String(
          data.text || "The factory stopped before finishing.",
        );
      }
      break;
    case "tool":
      state.tools.push(event);
      break;
    case "handoff":
      state.messages.push(event);
      break;
    case "gate":
      state.gates.set(String(data.name), data);
      break;
    case "cost":
      if (Number.isFinite(data.usd)) state.usd = (state.usd ?? 0) + data.usd;
      if (Number.isSafeInteger(data.tokens) && data.tokens >= 0)
        state.tokens = (state.tokens ?? 0) + data.tokens;
      break;
    case "ship":
      state.ship = data;
      break;
  }
  return event;
}
function active() {
  if (state.failed) return [];
  return Array.from(state.tasks.values()).filter(
    (task) => task.status === "claimed",
  );
}
function finished() {
  return (
    state.failed ||
    [...state.tasks.values()].some(
      (t) => t.id === "ship" && ["done", "blocked"].includes(t.status),
    )
  );
}
function elapsed() {
  const end = source === "live" && !finished() ? Date.now() : state.last;
  const sec =
    state.start === null
      ? 0
      : Math.max(0, Math.floor((end - state.start) / 1000));
  return [Math.floor(sec / 60), sec % 60]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
}
function metrics() {
  const tasks = [...state.tasks.values()];
  const gates = [...state.gates.entries()];
  const unit = gates
    .filter(([name]) => /unit|test/i.test(name) && !/holdout/i.test(name))
    .at(-1)?.[1];
  const hold = gates.filter(([name]) => /holdout/i.test(name)).at(-1)?.[1];
  const values = {
    Elapsed: elapsed(),
    ...(state.provider === "codex"
      ? {
          "ChatGPT plan":
            state.tokens === null
              ? "Subscription"
              : state.tokens.toLocaleString() + " tokens",
        }
      : {
          Spend:
            state.usd === null && state.provider !== "claude"
              ? "—"
              : "$" + (state.usd ?? 0).toFixed(2),
        }),
    "Tasks done":
      tasks.filter((t) => t.status === "done").length + " / " + tasks.length,
    Tests: unit ? unit.passed + " / " + unit.total : "—",
    Holdout: hold?.total
      ? Math.round((hold.passed / hold.total) * 100) + "%"
      : "—",
    Working: new Set(
      active()
        .map((t) => t.owner)
        .filter(Boolean),
    ).size,
  };
  $("metrics").replaceChildren(
    ...Object.entries(values).map(([label, value]) => {
      const dl = el("dl");
      dl.append(el("dt", label), el("dd", value));
      return dl;
    }),
  );
}
function stageName() {
  const stagesInProgress = [...state.tasks.values()]
    .filter((task) => ["claimed", "review"].includes(task.status))
    .map((task) =>
      task.kind === "holdout"
        ? 1
        : task.kind === "ux"
          ? 3
          : stageFor[String(task.role).toLowerCase()],
    )
    .filter(Number.isInteger);
  return stages[Math.min(...stagesInProgress)] ?? "Starting";
}
function stageOf(task) {
  return task.kind === "holdout"
    ? 1
    : task.kind === "ux"
      ? 3
      : stageFor[String(task.role).toLowerCase()];
}
function progressBar() {
  const tasks = [...state.tasks.values()];
  const index = (list) => list.map(stageOf).filter(Number.isInteger);
  const open = index(
    tasks.filter((t) => ["claimed", "review"].includes(t.status)),
  );
  const closed = index(tasks.filter((t) => t.status === "done"));
  let current = !state.run
    ? -1
    : open.length
      ? Math.min(...open)
      : closed.length
        ? Math.max(...closed) + 1
        : 0;
  if (finished() && !state.failed) current = stages.length;
  $("progress-stages").replaceChildren(
    ...stages.map((name, i) => {
      const item = el("li");
      item.append(el("span", name, "step-name"));
      if (i < current) item.className = "done";
      if (i === current) {
        item.className = state.failed ? "failed" : "current";
        item.setAttribute("aria-current", "step");
        const inStage = tasks.filter((t) => stageOf(t) === i);
        const share = inStage.length
          ? inStage.filter((t) => t.status === "done").length / inStage.length
          : 0;
        item.style.setProperty("--fill", Math.max(12, share * 100) + "%");
      }
      return item;
    }),
  );
}
// Both engineers share one desk in the office.
const stationOf = (id) => roster[id]?.replace(/ \d+$/, "");
let shownWorker = "";
function workerPanel() {
  const ids = Object.keys(roster).filter((id) => stationOf(id) === shownWorker);
  const working = active().filter((t) => ids.includes(t.owner));
  const status = $("worker-status");
  status.textContent = working.length ? "Working" : "Idle";
  status.className = "eyebrow" + (working.length ? " working" : "");
  $("worker-title").textContent = shownWorker;
  const who = (id) => (ids.length > 1 ? roster[id] + " · " : "");
  const panel = $("worker-panel");
  panel.replaceChildren(el("h3", "Now"));
  if (working.length)
    for (const task of working) {
      const now = el("div", undefined, "now");
      now.append(
        el("strong", task.title || task.id),
        el("span", who(task.owner) + lanes[task.status]),
      );
      panel.append(now);
    }
  else panel.append(el("p", "Not on a task right now.", "empty"));
  const owned = [...state.tasks.values()].filter((t) => ids.includes(t.owner));
  panel.append(el("h3", "Tasks"));
  if (owned.length) {
    const list = el("ul", undefined, "task-list");
    for (const task of owned) {
      const item = el("li");
      item.append(
        el("span", task.title || task.id),
        el("small", who(task.owner) + lanes[task.status]),
      );
      list.append(item);
    }
    panel.append(list);
  } else panel.append(el("p", "No tasks yet.", "empty"));
  const history = [...state.messages, ...state.tools]
    .filter(
      (e) =>
        ids.includes(e.agent) ||
        (e.type === "handoff" &&
          (ids.includes(e.data.from) || ids.includes(e.data.to))),
    )
    .sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))
    .slice(0, 80);
  panel.append(el("h3", "History"));
  if (!history.length) panel.append(el("p", "No activity yet.", "empty"));
  for (const e of history)
    panel.append(
      entry(
        e,
        e.type === "handoff"
          ? "Handoff"
          : e.type === "tool"
            ? (e.data.name ?? "Tool")
            : roster[e.agent],
        e.type === "handoff"
          ? handoffText(e)
          : (e.data.text ?? e.data.detail ?? ""),
      ),
    );
}
function openWorker(name) {
  shownWorker = name;
  workerPanel();
  if (!$("worker-dialog").open) {
    openDialog("worker-dialog", office.tag?.(name) ?? $("office-canvas"));
    growFrom($("worker-dialog"), office.figure?.(name));
  }
}
// Pixel-stepped grow: the panel unfolds out of the agent in chunky frames.
const calm = matchMedia("(prefers-reduced-motion: reduce)");
function growFrom(dialog, from, reverse = false) {
  if (!from || calm.matches || !dialog.animate) return null;
  const to = dialog.getBoundingClientRect();
  const sx = Math.max(0.04, from.width / to.width),
    sy = Math.max(0.04, from.height / to.height);
  const dx = from.left + from.width / 2 - (to.left + to.width / 2),
    dy = from.top + from.height / 2 - (to.top + to.height / 2);
  const start = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
  const frames = [
    { transform: start, opacity: 0.4 },
    { transform: "none", opacity: 1 },
  ];
  const timing = {
    duration: reverse ? 200 : 320,
    easing: "steps(9, end)",
    fill: "both",
  };
  // Content appears once the box has opened, so text never squashes.
  const inner = [...dialog.children];
  inner.forEach((child) =>
    child.animate([{ opacity: 0 }, { opacity: 0, offset: 0.6 }, { opacity: 1 }], {
      ...timing,
      easing: "steps(3, end)",
      direction: reverse ? "reverse" : "normal",
    }),
  );
  return dialog.animate(frames, {
    ...timing,
    direction: reverse ? "reverse" : "normal",
  });
}
function handoffText(e) {
  const { from, to, title, taskId } = e.data;
  return (
    (roster[from] ?? from) +
    " passed “" +
    (title || taskId) +
    "” to " +
    (roster[to] ?? to) +
    "."
  );
}
function progressText(text) {
  const line = String(text || "")
    .replace(/@[\w-]+/g, (id) => roster[id.slice(1)] ?? id)
    .replace(/\s+/g, " ")
    .trim();
  const sentence = line.match(/^.*?[.!?](?:\s|$)/)?.[0]?.trim() ?? line;
  return sentence.length <= 100
    ? sentence
    : sentence.slice(0, 97).replace(/\s+\S*$/, "") + "…";
}
function animateEvent(e) {
  if (e.type === "handoff") {
    const { from, to, title, taskId } = e.data;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches)
      $("office-update").textContent = handoffText(e);
    else if (roster[from] && roster[to])
      office.handoff(roster[from], roster[to], title || taskId, source !== "live");
  } else if (e.type === "msg" && roster[e.agent] && e.data.text) {
    office.bubble(roster[e.agent], progressText(e.data.text));
  }
}
function entry(e, title, text) {
  const article = el("article", undefined, "entry"),
    head = el("div");
  head.append(el("strong", title), el("time", time(e.ts)));
  article.append(head, el("p", text));
  return article;
}
function channel() {
  const list = $("messages");
  const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 8;
  $("post-count").textContent = state.messages.length + " posts";
  list.replaceChildren(
    ...state.messages.map((e) =>
      e.type === "handoff"
        ? entry(e, "Handoff", handoffText(e))
        : entry(
            e,
            roster[e.agent] ?? (e.agent === "factory" ? "Factory" : e.agent),
            e.data.text,
          ),
    ),
  );
  if (!state.messages.length)
    list.append(el("p", "Agent messages will appear here.", "empty"));
  if (stick) list.scrollTop = list.scrollHeight;
}
function workerDetail() {
  const who = $("worker-select").value;
  const task = active().find((t) => t.owner === who);
  const panel = $("worker-detail");
  const group = (title) => {
    const section = el("section", undefined, "worker-group");
    section.append(el("h3", title));
    panel.append(section);
    return section;
  };
  panel.replaceChildren();
  group("Current task").append(
    el("p", task ? task.title : "No current task.", task ? "" : "empty"),
  );
  for (const [title, events] of [
    ["Updates", state.messages],
    ["Tool activity", state.tools],
  ]) {
    const rows = events.filter(
      (e) => e.agent === who || (e.type === "handoff" && e.data.from === who),
    );
    const section = group(title);
    if (!rows.length) section.append(el("p", "No activity yet.", "empty"));
    for (const e of rows) {
      section.append(
        entry(
          e,
          e.data.name ?? roster[who],
          e.type === "handoff"
            ? handoffText(e)
            : (e.data.text ?? e.data.detail ?? ""),
        ),
      );
    }
  }
}
function board() {
  $("board-count").textContent = state.tasks.size + " tasks";
  $("board").replaceChildren(
    ...Object.entries(lanes).map(([status, title]) => {
      const tasks = [...state.tasks.values()].filter(
        (t) => t.status === status,
      );
      const lane = el("div", undefined, "lane"),
        head = el("h3", title);
      head.append(el("span", tasks.length));
      lane.append(head);
      for (const task of tasks) {
        const card = el(
          "article",
          undefined,
          "card" + (task.kind === "bug" ? " bug" : ""),
        );
        card.append(
          el("strong", (task.kind === "bug" ? "Bug · " : "") + task.title),
          el(
            "small",
            task.owner ? (roster[task.owner] ?? task.owner) : task.role,
          ),
        );
        lane.append(card);
      }
      return lane;
    }),
  );
}
function url(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value, location.href);
    return ["https:", "http:"].includes(parsed.protocol) ? parsed.href : null;
  } catch {
    return null;
  }
}
let renderedShip;
function release() {
  const panel = $("ship"),
    data = state.ship;
  if (data === renderedShip) return;
  renderedShip = data;
  panel.replaceChildren();
  if (!data) {
    panel.append(
      el(
        "p",
        "The preview and acceptance results appear when a build ships.",
        "empty",
      ),
    );
    return;
  }
  const href = url(data.url),
    pr = url(data.pr);
  const links = el("p", undefined, "ship-links");
  for (const [name, dest] of [
    ["Open preview", href],
    ["View pull request", pr],
  ]) {
    if (!dest) continue;
    const a = el("a", name);
    a.href = dest;
    a.rel = "noopener noreferrer";
    a.target = "_blank";
    links.append(a);
  }
  if (links.childElementCount) panel.append(links);
  if (href) {
    const frame = el("iframe");
    frame.title = "Shipped app preview";
    const localPreview = /^\/preview\/[a-zA-Z0-9_-]+\/$/.test(data.url);
    frame.setAttribute(
      "sandbox",
      localPreview
        ? "allow-scripts allow-forms allow-same-origin"
        : "allow-scripts",
    );
    frame.referrerPolicy = "no-referrer";
    frame.src = href;
    panel.append(frame);
  }
  if (Array.isArray(data.criteria) && data.criteria.length) {
    const table = el("table", undefined, "trace");
    const headings = table.createTHead().insertRow();
    for (const title of ["Criterion", "Test", "Result"])
      headings.append(el("th", title));
    const body = table.createTBody();
    for (const item of data.criteria) {
      if (!item || typeof item !== "object") continue;
      const row = body.insertRow();
      for (const value of [
        item.criterion ?? item.title ?? item.id,
        item.test ?? item.id,
        item.status ??
          (item.passed === true
            ? "Passed"
            : item.passed === false
              ? "Failed"
              : "Pending"),
      ])
        row.append(el("td", value ?? "—"));
    }
    panel.append(table);
  }
}
function failureReason() {
  if (!state.failed) return "";
  if (
    /browser.*(?:failed to launch|could not (?:start|launch)|launch.*fail)|browserType\.launch|executable doesn't exist|failed to launch.*browser/i.test(
      state.failure,
    )
  )
    return "The test browser could not start. The browser checks did not run, so their outcome is unknown.";
  return state.failure.replace(/^Error:\s*/, "");
}
function answer(raw) {
  if (!state.run) return "There are no updates for this run yet.";
  const question = raw.toLowerCase();
  const workers = active().map(
    (t) => (roster[t.owner] ?? t.owner) + " is working on “" + t.title + "”.",
  );
  const latest = state.messages.at(-1);
  const lastPost =
    latest &&
    (latest.type === "handoff"
      ? handoffText(latest)
      : String(latest.data.text || ""));
  if (/why|stop|error|fail|wrong|stuck/.test(question) && state.failed)
    return failureReason();
  if (
    /handoff|hand.?off|pass(?:ed|ing)? (?:it|the (?:work|task|folder))|deliver|transfer/.test(
      question,
    )
  ) {
    const transfer = state.messages.findLast((e) => e.type === "handoff");
    return transfer
      ? handoffText(transfer)
      : "This run has no recorded handoffs yet.";
  }
  if (/check|test|pass|verify/.test(question)) {
    const results = [...state.gates.values()]
      .filter((g) => Number.isFinite(g.total))
      .map((g) => g.name + ": " + g.passed + " of " + g.total + " passed.");
    return (
      [state.failed ? failureReason() : "", ...results]
        .filter(Boolean)
        .join(" ") ||
      "The factory has not reported test results for this run yet."
    );
  }
  if (/who|working|busy/.test(question))
    return (
      workers.join(" ") ||
      (finished()
        ? "No one is working on this run now."
        : "No worker has a claimed task right now.")
    );
  if (/brief|building|request|idea/.test(question) && state.idea)
    return "The brief is “" + state.idea + "”.";
  if (/status|stage|progress|happen|update|stop|why|done|latest/.test(question))
    return state.failed
      ? failureReason()
      : finished()
        ? "This run finished. The release details are available in the run record."
        : workers.join(" ") ||
          lastPost ||
          "The factory is waiting for its next update.";
  const role = Object.entries(roster).find(([, name]) =>
    question.includes(name.toLowerCase()),
  );
  if (role) {
    const task = active().find((t) => t.owner === role[0]);
    if (task) return role[1] + " is working on “" + task.title + "”.";
    const post = state.messages.findLast(
      (e) => e.agent === role[0] && e.type === "msg",
    );
    return post
      ? role[1] + " last reported: " + post.data.text
      : role[1] + " has no current task or recorded update.";
  }
  return "I can answer from this run’s record. Ask who is working, what the last handoff was, or whether the checks ran.";
}
function awaitingSpec() {
  return (
    source === "live" &&
    !finished() &&
    state.tasks.get("spec")?.status === "review" &&
    Boolean(state.gates.get("spec-review"))
  );
}
// The shipped app's preview link, once a run has launched successfully.
function previewUrl() {
  return !state.failed && !pendingAttempt && !waitingForRun && source !== "demo"
    ? url(state.ship?.url)
    : null;
}
function runControls() {
  const btn = $("new-run");
  const running = source === "live" && state.run && !finished();
  const preview = previewUrl();
  // After a launch the dock button opens the result, at the same width as
  // the "I want to build a new project" button it replaces.
  btn.classList.toggle("preview", Boolean(preview));
  // Only touch the label, and only when it changes: replacing the button's
  // children on every render tore down its hover animation mid-interaction.
  const label = preview
    ? "Open preview"
    : pendingAttempt || waitingForRun
      ? "Starting…"
      : awaitingSpec()
        ? "Review spec"
        : running
          ? stageName()
          : state.failed && source === "live" && state.idea
            ? "Retry run"
            : "I want to build a new project";
  const target = btn.querySelector(":scope > .px-label") ?? btn;
  if (target.textContent !== label) target.textContent = label;
  btn.disabled = Boolean(
    waitingForRun || pendingAttempt || (running && !awaitingSpec()),
  );
  // Offered once a project exists; before that the dock button starts one.
  $("new-brief").hidden = !(source === "live" && state.run);
  $("new-brief").disabled = Boolean(waitingForRun || pendingAttempt);
  $("run-reason").textContent = $("run-reason").title =
    launchError || failureReason();
}
// One plain-language line under the project title.
function runState() {
  if (!state.run) return "";
  if (state.failed) return "Stopped";
  if (finished()) return "Finished";
  if (source !== "live") return stageName() + " stage";
  if (awaitingSpec()) return "Waiting for your spec review";
  const busy = active().length;
  return (
    stageName() +
    " stage" +
    (busy ? " · " + busy + (busy === 1 ? " worker" : " workers") + " busy" : "")
  );
}
function render() {
  $("idea").textContent =
    state.idea || (state.run ? "Factory run" : "Waiting for a run");
  $("run-state").textContent = runState();
  $("run-id").textContent = state.run + (state.failed ? " · Run failed" : "");
  selectSpecReview(
    // Step 1 stays after the run ends, so step 2 never stands alone. Demo
    // runs have no stored spec.
    source !== "demo" ? state.run : undefined,
    state.gates.get("spec-review")?.revision,
    state.failed ? "stopped" : finished() ? "finished" : "",
  );
  // A new live project shows only its spec until you approve it; tasks,
  // workers and release appear once the team starts building.
  $("build-step").hidden =
    source === "live" &&
    !!state.run &&
    !finished() &&
    !state.failed &&
    !specApproved();
  metrics();
  progressBar();
  if ($("worker-dialog").open) workerPanel();
  office.setWorkers(
    active()
      .map((t) => roster[t.owner])
      .filter(Boolean),
  );
  if ($("channel-dialog").open) channel();
  board();
  if ($("worker-select").closest("details").open) workerDetail();
  release();
  runControls();
}
function pause() {
  clearTimeout(timer);
  timer = undefined;
  $("play").textContent =
    cursor === tape.length && tape.length ? "Restart" : "Play";
}
function progress() {
  $("seek").max = tape.length;
  $("seek").value = cursor;
  $("position").textContent = cursor + " / " + tape.length;
}
function seek(index) {
  pause();
  reset();
  cursor = index;
  tape
    .slice(0, index)
    .forEach((event, position) => apply(event, "replay-" + position));
  render();
  progress();
  pause();
}
function step() {
  if (cursor >= tape.length) {
    pause();
    return;
  }
  const event = tape[cursor++];
  const update = apply(event, "replay-" + (cursor - 1));
  render();
  if (update) animateEvent(update);
  progress();
  if (cursor === tape.length) {
    pause();
    return;
  }
  const gap = Date.parse(tape[cursor].ts) - Date.parse(event.ts);
  timer = setTimeout(step, Math.min(1200, Math.max(100, gap)) / speed);
}
function play() {
  if (timer) {
    pause();
    return;
  }
  if (!tape.length) return;
  if (cursor === tape.length) seek(0);
  $("play").textContent = "Pause";
  step();
}
// Restore the committed prefix without animation, then subscribe immediately after it.
// An append between these requests is delivered by SSE using the snapshot cursor.
async function connectLive(gen) {
  try {
    const res = await fetch("/replay", { cache: "no-store" });
    if (!res.ok) throw Error("History unavailable");
    const events = await res.json();
    if (gen !== loadNumber) return;
    const run = events.at(-1)?.run;
    if (!pendingAttempt || pendingAttempt === run) {
      if (pendingAttempt === run) pendingAttempt = undefined;
      events.forEach((e, i) => apply(e, e.run + "/" + (i + 1)));
    }
    render();
    const cursor = run
      ? "?after=" + encodeURIComponent(run + "/" + events.length)
      : "";
    stream = new EventSource("/events" + cursor);
    stream.onopen = () => {
      if (gen === loadNumber) $("connection").textContent = "Live";
    };
    stream.onmessage = ({ data, lastEventId }) => {
      if (gen !== loadNumber) return;
      let event;
      try {
        event = JSON.parse(data);
      } catch {
        return;
      }
      if (pendingAttempt && pendingAttempt !== event.run) return;
      if (pendingAttempt === event.run) pendingAttempt = undefined;
      const update = apply(event, lastEventId);
      if (!update) return;
      animateEvent(update);
      scheduleRender();
    };
    stream.onerror = () => {
      if (gen !== loadNumber) return;
      stream.close();
      reconnect(gen);
    };
  } catch {
    if (gen === loadNumber) reconnect(gen);
  }
}
let frame;
function scheduleRender() {
  if (!frame)
    frame = requestAnimationFrame(() => {
      frame = undefined;
      render();
    });
}
function reconnect(gen) {
  $("connection").textContent = "Reconnecting…";
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => connectLive(gen), 1200);
}
async function setSource(next) {
  const gen = ++loadNumber;
  stream?.close();
  clearTimeout(reconnectTimer);
  stream = null;
  pause();
  reset();
  tape = [];
  cursor = 0;
  source = next;
  if (next !== "live") pendingAttempt = undefined;
  launchError = "";
  $("source").value = source;
  $("playback").hidden = source === "live";
  progress();
  render();
  if (source === "live") {
    $("connection").textContent = "Connecting…";
    await connectLive(gen);
    return;
  }
  try {
    if (next === "demo") tape = demoEvents;
    else {
      $("connection").textContent = "Loading last run…";
      const res = await fetch("/replay");
      if (!res.ok) throw Error();
      const events = await res.json();
      if (gen !== loadNumber) return;
      if (!Array.isArray(events)) throw Error();
      tape = events;
    }
    $("connection").textContent =
      next === "demo"
        ? "Demo"
        : tape.length
          ? "Last run"
          : "No saved run";
    seek(0);
    // The demo plays itself so visitors see the team hand work along.
    if (next === "demo") play();
  } catch {
    if (gen === loadNumber) $("connection").textContent = "Replay unavailable";
  }
}
$("source").onchange = (e) => setSource(e.target.value);
$("play").onclick = play;
$("seek").oninput = (e) => seek(Number(e.target.value));
$("speed").onclick = () => {
  speed = speed === 4 ? 1 : speed * 2;
  $("speed").textContent = speed + "×";
};
function openDialog(id, launcher) {
  const dialog = $(id);
  dialog.showModal();
  dialog.addEventListener("close", () => launcher.focus(), { once: true });
}
function openBrief(launcher) {
  $("run-error").textContent = "";
  openDialog("run-dialog", launcher);
  $("run-idea").focus();
}
$("new-brief").onclick = () => openBrief($("new-brief"));
$("new-run").onclick = () => {
  const preview = previewUrl();
  if (preview) {
    open(preview, "_blank", "noopener,noreferrer");
    return;
  }
  if (awaitingSpec()) {
    $("spec-review").scrollIntoView({ block: "center" });
    $("spec-approve").focus({ preventScroll: true });
  } else if (source === "live" && state.failed && state.idea)
    startRun(state.idea);
  else openBrief($("new-run"));
};
// Place a pop-up just above its dock button, aligned to the button's outer
// edge, and grow it out of that corner.
function anchorAbove(dialog, button, side) {
  const r = button.getBoundingClientRect();
  const gap = innerHeight - r.top + 12;
  dialog.style.setProperty("--dock-gap", gap + "px");
  dialog.style.bottom = gap + "px";
  dialog.style.top = "auto";
  dialog.style.left = side === "left" ? Math.max(12, r.left) + "px" : "auto";
  dialog.style.right =
    side === "right" ? Math.max(12, innerWidth - r.right) + "px" : "auto";
  dialog.style.transformOrigin = side + " bottom";
}
$("channel-open").onclick = () => {
  anchorAbove($("channel-dialog"), $("channel-open"), "right");
  openDialog("channel-dialog", $("channel-open"));
  channel();
};
$("ask-open").onclick = () => {
  anchorAbove($("ask-dialog"), $("ask-open"), "left");
  openDialog("ask-dialog", $("ask-open"));
  $(matchMedia("(pointer: coarse)").matches ? "ask-title" : "ask-input").focus({ preventScroll: true });
};
// Questions go to Codex with this run's full record; the quick local answer
// covers the case where Codex is unavailable.
function updateAskComposer() {
  const input = $("ask-input");
  input.style.height = "auto";
  if (input.scrollHeight) input.style.height = input.scrollHeight + "px";
  $("ask-send").disabled = askPending || !input.value.trim();
  $("ask-starters").hidden = Boolean(input.value.trim());
}
$("ask-input").oninput = updateAskComposer;
$("ask-input").onkeydown = (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault();
    $("ask-form").requestSubmit();
  }
};
$("ask-starters").onclick = (event) => {
  const button = event.target.closest("button");
  if (button) sendQuestion(button.textContent, source !== "live");
};
$("ask-form").onsubmit = (event) => {
  event.preventDefault();
  sendQuestion($("ask-input").value.trim());
};
async function sendQuestion(question, useReplaySnapshot = false) {
  if (!question || askPending) return;
  askPending = true;
  const turns = askTurns;
  const history = $("ask-history");
  const user = entry({ ts: Date.now() }, "You", question);
  user.classList.add("ask-user");
  const reply = entry({ ts: Date.now() }, "Scramble", "Thinking…");
  reply.classList.add("pending");
  $("ask-welcome").hidden = true;
  history.append(user, reply);
  $("ask-input").value = "";
  updateAskComposer();
  if (!matchMedia("(pointer: coarse)").matches)
    $("ask-input").focus({ preventScroll: true });
  reply.scrollIntoView({ block: "nearest" });
  const text = useReplaySnapshot
    ? answer(question)
    : await requestAskAnswer(question, turns);
  if (turns !== askTurns) return;
  askPending = false;
  updateAskComposer();
  turns.push({ role: "user", text: question }, { role: "assistant", text });
  reply.classList.remove("pending");
  reply.querySelector("p").textContent = text;
}
async function requestAskAnswer(question, turns) {
  const history = turns.slice(-10).map(({ role, text }) => ({
    role,
    text: text.slice(0, 2000),
  }));
  try {
    const res = await fetch("/api/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, run: state.run, history }),
    });
    const body = await res.json();
    if (!res.ok || !body.answer) throw Error("Ask failed");
    return body.answer;
  } catch {
    return answer(question);
  }
}
document
  .querySelectorAll("dialog .close")
  .forEach((btn) => (btn.onclick = () => closeDialog(btn.closest("dialog"))));
// The worker panel folds back into its agent; other dialogs close at once.
function closeDialog(dialog) {
  const anim =
    dialog.id === "worker-dialog"
      ? growFrom(dialog, office.figure?.(shownWorker), true)
      : null;
  if (!anim) return dialog.close();
  anim.onfinish = () => {
    dialog.close();
    dialog.getAnimations({ subtree: true }).forEach((a) => a.cancel());
  };
}
$("worker-dialog").addEventListener("cancel", (e) => {
  e.preventDefault();
  closeDialog($("worker-dialog"));
});
$("run-form").onsubmit = (e) => {
  e.preventDefault();
  const idea = $("run-idea").value.trim();
  if (idea) startRun(idea);
  else $("run-error").textContent = "Enter a brief to start the run.";
};
async function startRun(idea) {
  if (waitingForRun || pendingAttempt) return;
  waitingForRun = true;
  $("submit-run").disabled = true;
  $("run-error").textContent = "";
  launchError = "";
  runControls();
  try {
    if (staticSite)
      throw Error("This is a demo. Run Scramble locally to build your own app.");
    const res = await fetch("/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idea }),
    });
    const result = await res.json();
    if (!res.ok)
      throw Error(result.error || "The factory could not start this run.");
    pendingAttempt = result.runId;
    $("run-dialog").close();
    $("run-idea").value = "";
    await setSource("live");
  } catch (err) {
    launchError = err.message || "The factory could not start this run.";
    $("run-error").textContent = launchError;
  } finally {
    waitingForRun = false;
    $("submit-run").disabled = false;
    runControls();
  }
}
$("worker-select").replaceChildren(
  ...Object.entries(roster).map(([id, label]) => new Option(label, id)),
);
$("worker-select").onchange = workerDetail;
$("worker-select")
  .closest("details")
  .addEventListener("toggle", () => {
    if ($("worker-select").closest("details").open) workerDetail();
  });
$("office-canvas").addEventListener("worker-select", (e) =>
  openWorker(e.detail.name),
);
office.mount($("office-canvas"));
setInterval(() => {
  if (source === "live" && state.start !== null && !finished())
    $("metrics").querySelector("dd").textContent = elapsed();
}, 1000);
// A static host (no Scramble server) can only play the demo run.
const staticSite = !(await fetch("/healthz", { cache: "no-store" })
  .then((r) => r.ok)
  .catch(() => false));
if (staticSite)
  $("source").querySelectorAll("option:not([value=demo])").forEach((o) => o.remove());
setSource(
  staticSite || new URLSearchParams(location.search).has("demo") ? "demo" : "live",
);
addEventListener("spec-status", () => render());
