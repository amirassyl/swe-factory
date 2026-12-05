import { demoEvents, demoStart } from "./demo.js";
import { selectSpecReview } from "./spec-review.js";
import { drawDesk } from "./floor.js";

const $ = (id) => document.getElementById(id);
const roster = {
  pm: "Product manager",
  architect: "Architect",
  designer: "Designer",
  "eng-1": "Engineer 1",
  "eng-2": "Engineer 2",
  qa: "QA",
  reviewer: "Reviewer",
  release: "Release",
};
const stages = ["Spec", "Design", "Build", "QA", "Review", "Ship"];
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
  reviewer: 4,
  release: 5,
};
const seen = new Set();
let state,
  source,
  stream,
  tape = [],
  cursor = 0,
  timer,
  speed = 1,
  selectedAgent,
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
    gates: new Map(),
    ship: null,
    failed: false,
  };
  seen.clear();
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
  const key = eventId || JSON.stringify(event);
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
      if (data.id && Object.hasOwn(lanes, data.status))
        state.tasks.set(data.id, data);
      break;
    case "msg":
      state.messages.push(event);
      if (event.agent === "factory" && data.status === "failed")
        state.failed = true;
      break;
    case "tool":
      state.tools.push(event);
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
  const stage = (task) => {
    if (task.kind === "holdout") return 1;
    if (task.kind === "ux" || task.kind === "review") return 4;
    return stageFor[String(task.role).toLowerCase()] ?? -1;
  };
  const busy = tasks.filter((t) => ["claimed", "review"].includes(t.status));
  const unfinished = tasks.filter((t) => t.status !== "done");
  // If planning and QA preparation overlap, show the earliest active production stage.
  const current = busy.length
    ? Math.min(...busy.map(stage).filter((i) => i >= 0))
    : unfinished.length
      ? Math.min(...unfinished.map(stage).filter((i) => i >= 0))
      : tasks.length
        ? 5
        : -1;
  $("stages").replaceChildren(
    ...stages.map((name, i) =>
      el("li", name, i === current ? "current" : i < current ? "past" : ""),
    ),
  );
}
function desks() {
  const ids = new Set(Object.keys(roster));
  for (const task of state.tasks.values()) if (task.owner) ids.add(task.owner);
  const focused = document.activeElement?.dataset.agent;
  $("floor").replaceChildren(
    ...[...ids].map((agent, index) => {
      const task = active().find((t) => t.owner === agent);
      const message = state.messages.findLast((e) => e.agent === agent);
      const button = el("button", undefined, "desk" + (task ? " working" : ""));
      button.dataset.agent = agent;
      button.setAttribute("aria-label", (roster[agent] ?? agent) + " activity");
      const canvas = el("canvas");
      canvas.width = 80;
      canvas.height = 43;
      canvas.setAttribute("aria-hidden", "true");
      drawDesk(canvas, index, Boolean(task));
      const name = el("strong");
      name.append(
        el("i", undefined, "desk-status"),
        document.createTextNode(roster[agent] ?? agent),
      );
      const bubble = el("span", message?.data.text ?? "", "bubble");
      bubble.title = bubble.textContent;
      button.append(bubble, canvas, name, el("small", task?.title ?? "Idle"));
      button.onclick = () => {
        selectedAgent = agent;
        detail();
        $("agent-dialog").showModal();
      };
      return button;
    }),
  );
  if (focused) deskFor(focused)?.focus({ preventScroll: true });
}
function deskFor(id) {
  return [...$("floor").querySelectorAll(".desk")].find(
    (btn) => btn.dataset.agent === id,
  );
}
function animateMessage(event) {
  if (
    event?.type !== "msg" ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  )
    return;
  const mention = String(event.data.text).match(/@([\w-]+)/)?.[1];
  const from = deskFor(event.agent),
    to = deskFor(mention);
  if (!from || !to || from === to) return;
  const envelope = el("span", undefined, "handoff");
  envelope.setAttribute("aria-hidden", "true");
  const x = from.offsetLeft + from.offsetWidth / 2,
    y = from.offsetTop + from.offsetHeight / 2;
  envelope.style.left = x + "px";
  envelope.style.top = y + "px";
  $("floor").append(envelope);
  const dx = to.offsetLeft + to.offsetWidth / 2 - x,
    dy = to.offsetTop + to.offsetHeight / 2 - y;
  const animation = envelope.animate(
    [
      { transform: "translate(0,0)" },
      { transform: "translate(" + dx + "px," + dy + "px)" },
    ],
    { duration: 650, easing: "ease-in-out" },
  );
  animation.onfinish = () => envelope.remove();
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
      entry(e, roster[e.agent] ?? e.agent, e.data.text),
    ),
  );
  if (!state.messages.length)
    list.append(el("p", "Agent messages will appear here.", "empty"));
  if (stick) list.scrollTop = list.scrollHeight;
}
function detail() {
  if (!selectedAgent) return;
  $("agent-title").textContent = roster[selectedAgent] ?? selectedAgent;
  const task = active().find((t) => t.owner === selectedAgent);
  const content = $("agent-detail");
  content.replaceChildren(el("p", task?.title ?? "Idle"));
  for (const [title, events] of [
    ["Messages", state.messages],
    ["Tool log", state.tools],
  ]) {
    content.append(el("h3", title));
    const rows = events.filter((e) => e.agent === selectedAgent);
    if (!rows.length) content.append(el("p", "No activity yet.", "empty"));
    for (const e of rows)
      content.append(
        entry(
          e,
          e.data.name ?? roster[selectedAgent] ?? selectedAgent,
          e.data.text ?? e.data.detail ?? "",
        ),
      );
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
            task.owner ? roster[task.owner] ?? task.owner : task.role,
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
  for (const [name, dest] of [
    ["Open preview", href],
    ["View pull request", pr],
  ]) {
    if (!dest) continue;
    const a = el("a", name);
    a.href = dest;
    a.rel = "noopener noreferrer";
    a.target = "_blank";
    panel.append(a);
  }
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
function render(event) {
  $("idea").textContent =
    state.idea || (state.run ? "Factory run" : "Waiting for a run");
  $("run-id").textContent = state.run + (state.failed ? " · Run failed" : "");
  selectSpecReview(
    source === "live" && !finished() ? state.run : undefined,
    state.gates.get("spec-review")?.revision,
  );
  metrics();
  desks();
  channel();
  detail();
  board();
  release();
  animateMessage(event);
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
  apply(event, "replay-" + (cursor - 1));
  render(event);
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
async function setSource(next) {
  const gen = ++loadNumber;
  stream?.close();
  stream = null;
  pause();
  reset();
  tape = [];
  cursor = 0;
  source = next;
  $("source").value = source;
  $("playback").hidden = source === "live";
  progress();
  render();
  if (source === "live") {
    $("connection").textContent = "Connecting";
    stream = new EventSource("/events");
    stream.onopen = () => {
      if (gen === loadNumber) $("connection").textContent = "Live engine";
    };
    stream.onmessage = ({ data, lastEventId }) => {
      if (gen !== loadNumber) return;
      try {
        const event = JSON.parse(data);
        apply(event, lastEventId);
        render(event);
      } catch {
        /* Ignore incomplete events. */
      }
    };
    stream.onerror = () => {
      if (gen === loadNumber) $("connection").textContent = "Reconnecting";
    };
    return;
  }
  try {
    if (next === "demo") tape = demoEvents;
    else {
      $("connection").textContent = "Loading replay";
      const res = await fetch("/replay");
      if (!res.ok) throw Error();
      const events = await res.json();
      if (gen !== loadNumber) return;
      if (!Array.isArray(events)) throw Error();
      tape = events;
    }
    $("connection").textContent =
      next === "demo"
        ? "Demo fixture"
        : tape.length
          ? "Saved replay"
          : "No saved run";
    seek(next === "demo" ? demoStart : 0);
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
$("new-run").onclick = () => {
  $("run-error").textContent = "";
  $("run-dialog").showModal();
  $("run-idea").focus();
};
document
  .querySelectorAll("dialog .close")
  .forEach((btn) => (btn.onclick = () => btn.closest("dialog").close()));
$("run-form").onsubmit = async (e) => {
  e.preventDefault();
  const idea = $("run-idea").value.trim();
  if (waitingForRun) return;
  if (!idea) {
    $("run-error").textContent = "Enter an idea to start the run.";
    return;
  }
  waitingForRun = true;
  $("submit-run").disabled = true;
  $("run-error").textContent = "";
  try {
    const res = await fetch("/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idea }),
    });
    if (!res.ok)
      throw Error(
        res.status === 409
          ? "Another run is active. Check the live engine."
          : "The engine could not start the run. Check its connection and try again.",
      );
    $("run-dialog").close();
    $("run-idea").value = "";
    await setSource("live");
  } catch (err) {
    $("run-error").textContent = err.message;
  } finally {
    waitingForRun = false;
    $("submit-run").disabled = false;
  }
};
setInterval(() => {
  if (source === "live" && state.start !== null && !finished())
    $("metrics").querySelector("dd").textContent = elapsed();
}, 1000);
setSource(new URLSearchParams(location.search).has("demo") ? "demo" : "live");
