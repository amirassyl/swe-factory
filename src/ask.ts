import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startRpc, turnFailure, type RpcMessage } from "./codex-rpc.js";

// Ask Scramble: answer any question about Scramble itself or the current
// build from the run's own record. The model sees a read-only snapshot and
// has no tools, so it can explain but never change the run.

const PRODUCT = `Scramble is a local "software factory" dashboard. A person types a brief
(for example "a journal app with japan aesthetics") and a team of AI workers,
running on Codex with the person's ChatGPT plan, turns it into a working web app.

The office shows seven desks. Display names map to internal roles:
- Manager (pm, PM): writes SPEC.md, criteria.json (acceptance criteria AC-1, AC-2…)
  and assumptions.json. The person approves or revises the spec ("Review spec").
- Architect (architect): writes DESIGN.md and splits the build into 2–6 engineering tasks.
- Designer (designer): writes UI.md, later reviews the rendered interface (UX review).
- Engineer 1 / Engineer 2 (eng-1, eng-2): implement features and fix bugs, with their own tests.
- Inspector (qa, QA): writes private holdout acceptance tests (holdout.json) and
  verifies the merged app against them.
- Auditor (reviewer): reviews correctness and security of the code.
- Distributor (release): releases the verified app.

Progress stages shown on the dashboard: Instructions (spec) → Design → Develop →
Review → Launch.

Board task flow: spec → architecture + design → holdout tests → features →
qa → ux + review → ship. When QA's checks fail, Scramble creates a "triage" task
to diagnose, then "bug" tasks for engineers, then re-runs QA. Each task may be
retried at most 3 times; a 4th failure stops the run with "Repair limit reached
for <task>". Other stop reasons include the time limit, a blocked board, or a
Codex/ChatGPT problem. "Retry run" starts a fresh run from the same brief.
Handoffs are when one worker's finished task unblocks another's. The Activity
feed lists worker posts; each worker's panel lists its tasks and history.`;

const SYSTEM =
  "You are Scramble's built-in assistant, answering questions in the dashboard's Ask panel. " +
  "Answer any question about Scramble itself or about the current build: the brief, spec, acceptance criteria, design, " +
  "code, tests, who did what, progress, handoffs, failures and why they happened, and what the person could do next. " +
  "Use only the product description and run record supplied. If the record does not contain the answer, say so plainly. " +
  "Be short and direct: two to five sentences, or a short list when listing. Use the dashboard's worker names " +
  "(Manager, Architect, Designer, Engineer 1, Engineer 2, Inspector, Auditor, Distributor), not internal ids. " +
  "Plain text only, no markdown headings or tables.";

const NAMES: Record<string, string> = {
  pm: "Manager",
  PM: "Manager",
  architect: "Architect",
  designer: "Designer",
  "eng-1": "Engineer 1",
  "eng-2": "Engineer 2",
  qa: "Inspector",
  QA: "Inspector",
  reviewer: "Auditor",
  release: "Distributor",
  factory: "Scramble",
};
const who = (id: unknown) => NAMES[String(id)] ?? String(id ?? "");

function read(file: string, limit: number) {
  try {
    const text = fs.readFileSync(file, "utf8");
    return text.length > limit ? text.slice(0, limit) + "\n…(truncated)" : text;
  } catch {
    return undefined;
  }
}
function lines(file: string): Record<string, any>[] {
  const text = read(file, 4_000_000) ?? "";
  return text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });
}
function clock(ts: unknown) {
  const d = new Date(String(ts));
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(11, 19) + "Z ";
}

// Condense the event log into the lines a person would care about.
function timeline(events: Record<string, any>[]) {
  const out: string[] = [];
  const lastStatus = new Map<string, string>();
  for (const e of events) {
    const d = e.data ?? {};
    const at = clock(e.ts);
    if (e.type === "msg" && d.text)
      out.push(at + who(e.agent) + (d.status ? " [" + d.status + "]" : "") + ": " + String(d.text).slice(0, 600));
    else if (e.type === "handoff")
      out.push(at + "Handoff: " + who(d.from) + " passed “" + d.title + "” to " + who(d.to) + ".");
    else if (e.type === "task" && d.id) {
      const status = d.status + (d.owner ? " (" + who(d.owner) + ")" : "");
      if (lastStatus.get(d.id) === status) continue;
      lastStatus.set(d.id, status);
      out.push(at + "Task " + d.id + " “" + String(d.title).slice(0, 300) + "” → " + status);
    } else if (e.type === "gate") {
      const results: any[] = Array.isArray(d.results) ? d.results : [];
      const failed = results.filter((r) => r && r.passed === false);
      out.push(
        at + "Check " + (d.name ?? "gate") +
          (Number.isFinite(d.total) ? ": " + d.passed + " of " + d.total + " passed" : "") +
          (failed.length
            ? ". Failed: " + failed.map((r) => (r.id ?? "") + " " + (r.title ?? "") + (r.detail ? " — " + String(r.detail).slice(0, 400) : "")).join("; ")
            : ""),
      );
    }
  }
  return out;
}

export function runContext(dir: string) {
  const app = path.join(dir, "app");
  const events = lines(path.join(dir, "events.jsonl"));
  const run = read(path.join(dir, "run.json"), 2000);
  const parts: string[] = ["# Run record", run ? "run.json: " + run : ""];
  for (const name of ["SPEC.md", "criteria.json", "assumptions.json", "DESIGN.md", "UI.md"]) {
    const text = read(path.join(app, name), 12000);
    if (text) parts.push("## " + name + "\n" + text);
  }
  const holdout = read(path.join(dir, "holdout.json"), 12000);
  if (holdout) parts.push("## holdout.json (Inspector's private acceptance tests)\n" + holdout);
  const board = read(path.join(dir, "board.json"), 20000);
  if (board) parts.push("## board.json (current tasks)\n" + board);
  const posts = lines(path.join(dir, "channel.jsonl"))
    .slice(-60)
    .map((p) => who(p.agent) + ": " + String(p.text ?? "").slice(0, 500));
  if (posts.length) parts.push("## Activity feed (latest)\n" + posts.join("\n"));
  const steps = timeline(events);
  if (steps.length) parts.push("## Timeline (latest " + Math.min(steps.length, 220) + " of " + steps.length + ")\n" + steps.slice(-220).join("\n"));
  const tokens = events
    .filter((e) => e.type === "cost")
    .reduce((n, e) => n + (Number(e.data?.tokens) || 0), 0);
  if (tokens) parts.push("Codex tokens used so far: " + tokens);
  const pub = path.join(app, "public");
  let budget = 40000;
  try {
    const files = fs.readdirSync(pub, { recursive: true, encoding: "utf8" }).sort();
    parts.push("## Built app files (app/public)\n" + files.join("\n"));
    for (const f of files) {
      if (budget <= 0 || !/\.(html|js|css|json)$/.test(f)) continue;
      const text = read(path.join(pub, f), Math.min(budget, 15000));
      if (!text) continue;
      budget -= text.length;
      parts.push("### " + f + "\n" + text);
    }
  } catch {
    // The app has no public files yet.
  }
  return parts.filter(Boolean).join("\n\n");
}

export type Turn = { role: "user" | "assistant"; text: string };

export function askPrompt(context: string, question: string, history: Turn[]) {
  return [
    "# About Scramble\n" + PRODUCT,
    context || "# Run record\nNo run has started yet.",
    history.length
      ? "# Conversation so far\n" + history.map((t) => (t.role === "user" ? "Person: " : "Scramble: ") + t.text).join("\n")
      : "",
    "# Question\n" + question,
  ]
    .filter(Boolean)
    .join("\n\n");
}

// One restricted Codex turn: read-only sandbox, no tools, no MCP, ChatGPT auth.
export async function askCodex(prompt: string, signal: AbortSignal) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "scramble-ask-"));
  try {
    const rpc = startRpc(directory, signal);
    try {
      let threadId: string | undefined;
      let turnId: string | undefined;
      let answer: string | undefined;
      let complete = false;
      let running = false;
      async function handle(message: RpcMessage) {
        const p = message.params ?? {};
        if (message.id !== undefined && message.method) {
          rpc.send({ id: message.id, error: { code: -32601, message: "Ask has no host actions." } });
          throw Error("Codex requested an unavailable host action.");
        }
        if (!running || p.threadId !== threadId) return;
        if (message.method === "item/started" && p.item?.type && !["agentMessage", "reasoning", "userMessage"].includes(p.item.type))
          throw Error("Codex attempted a tool while answering.");
        if (message.method === "item/completed" && p.item?.type === "agentMessage" && p.item.phase !== "commentary" && typeof p.item.text === "string")
          answer = p.item.text;
        if (message.method === "turn/completed") {
          if (turnId && p.turn?.id !== turnId) throw Error("Unexpected Codex turn completion");
          if (p.turn?.status !== "completed") throw turnFailure(p.turn?.error?.message ?? "");
          complete = true;
        }
      }
      const request = (method: string, params: unknown) => rpc.request(method, params, handle);
      await request("initialize", {
        clientInfo: { name: "swe-factory", title: "SWE Factory", version: "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      rpc.send({ method: "initialized" });
      const auth = await request("account/read", { refreshToken: false });
      if (auth?.account?.type !== "chatgpt")
        throw Error("Ask Scramble needs Codex signed in with ChatGPT. Run codex login.");
      const { config } = await request("config/read", { cwd: directory, includeLayers: false });
      const servers = Object.fromEntries(Object.keys(config?.mcp_servers ?? {}).map((n) => [n, { enabled: false }]));
      const started = await request("thread/start", {
        cwd: directory,
        runtimeWorkspaceRoots: [],
        environments: [],
        selectedCapabilityRoots: [],
        ephemeral: true,
        modelProvider: "openai",
        ...(process.env.FACTORY_MODEL ? { model: process.env.FACTORY_MODEL } : {}),
        sandbox: "read-only",
        approvalPolicy: "never",
        config: { mcp_servers: servers },
        baseInstructions: SYSTEM + " The host has no execution tools; answer directly.",
        dynamicTools: [],
      });
      if (started?.sandbox?.type !== "readOnly" || started.sandbox.networkAccess !== false || !started.thread?.id)
        throw Error("Codex did not start a restricted session.");
      threadId = started.thread.id;
      running = true;
      const turn = await request("turn/start", {
        threadId,
        environments: [],
        input: [{ type: "text", text: prompt, text_elements: [] }],
      });
      turnId = turn?.turn?.id;
      while (!complete) await handle(await rpc.read());
      if (!answer?.trim()) throw Error("Codex returned no answer.");
      return answer.trim();
    } finally {
      await rpc.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
