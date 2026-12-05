import express from "express";
import { randomUUID, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ZodError } from "zod";
import { decideReview, readReview, reviewOrphaned, ReviewConflict } from "./spec-review.js";
import { makeEmitter } from "./events.js";
import { previews } from "./preview.js";
import type { Turn } from "./ask.js";

const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/;
type StartRun = (options: {
  idea: string;
  run: string;
  dir: string;
}) => Promise<unknown>;

function latestLog(root: string) {
  if (!fs.existsSync(root)) return;
  let latest:
    | { id: string; file: string; started: number; modified: number }
    | undefined;
  for (const dir of fs.readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !safeId.test(dir.name)) continue;
    const file = path.join(root, dir.name, "events.jsonl");
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && (!latest || stat.birthtimeMs > latest.started)) {
      latest = {
        id: dir.name,
        file,
        started: stat.birthtimeMs,
        modified: stat.mtimeMs,
      };
    }
  }
  return latest;
}

// Only newline-terminated records are committed. A writer may be midway through the tail.
function records(file: string): unknown[] {
  const content = fs.readFileSync(file, "utf8");
  return content
    .slice(0, content.lastIndexOf("\n") + 1)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function processAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
// A run that never reached ship or failure and whose process is gone stopped
// mid-flight. Journal that once, so the dashboard offers Retry run instead of
// showing workers busy forever.
export function journalInterrupted(root: string, id: string, active?: string) {
  if (id === active) return false;
  const dir = path.join(root, id);
  let pid: unknown;
  try {
    pid = JSON.parse(fs.readFileSync(path.join(dir, "run.json"), "utf8")).pid;
  } catch {
    return false;
  }
  if (typeof pid !== "number" || pid === process.pid || processAlive(pid)) return false;
  const log = path.join(dir, "events.jsonl");
  if (!fs.existsSync(log)) return false;
  const events = records(log) as Array<{ type?: string; data?: { status?: string } }>;
  if (events.some((e) => e.type === "ship" || e.data?.status === "failed")) return false;
  makeEmitter(dir, id)("factory", "Factory", "msg", {
    status: "failed",
    text: "The run stopped because the Scramble server restarted. Retry run to start again.",
  });
  return true;
}

export function createDashboard(
  root: string,
  startRun: StartRun,
  publicDir = path.resolve("public"),
  openWorker = async (dir: string) =>
    (await import("./worker.js")).openWorker(dir),
  ask = async (dir: string | undefined, question: string, history: Turn[], signal: AbortSignal) => {
    const { askCodex, askPrompt, runContext } = await import("./ask.js");
    return askCodex(askPrompt(dir ? runContext(dir) : "", question, history), signal);
  },
) {
  const app = express();
  let active: string | undefined;
  app.disable("x-powered-by");
  // Hosting probe, answered before the password check.
  app.get("/healthz", (_req, res) => {
    res.type("text").send("ok");
  });
  // On a public host, every page and API needs the shared password: anyone
  // with the dashboard can start runs on your Codex plan.
  const password = process.env.SCRAMBLE_PASSWORD;
  if (password) {
    const expected = Buffer.from(password);
    app.use((req, res, next) => {
      const [scheme, encoded] = (req.get("authorization") ?? "").split(" ");
      const given = Buffer.from(
        scheme === "Basic" && encoded
          ? Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":")
          : "",
      );
      if (given.length === expected.length && timingSafeEqual(given, expected))
        return next();
      res.set("WWW-Authenticate", 'Basic realm="Scramble"').sendStatus(401);
    });
  }
  app.use((req, res, next) => {
    if (
      !["localhost", "127.0.0.1", "[::1]"].includes(req.hostname) &&
      !/^app-[0-9a-f]{32}\.localhost$/.test(req.hostname)
    )
      return res.sendStatus(403);
    next();
  });
  app.use(previews(root, openWorker));
  app.post("/run", express.json({ limit: "32kb" }), (req, res) => {
    const origin = req.get("origin");
    if (origin && origin !== "http://" + req.get("host"))
      return res.sendStatus(403);
    if (!req.is("application/json")) return res.sendStatus(415);
    const idea = req.body?.idea;
    if (typeof idea !== "string" || !idea.trim())
      return res.status(400).json({ error: "Enter an idea." });
    if (idea.trim().length > 8000)
      return res
        .status(400)
        .json({ error: "Keep the idea under 8,001 characters." });
    if (active)
      return res
        .status(409)
        .json({ error: "A run is in progress.", runId: active });
    const run =
      new Date().toISOString().replace(/[:.]/g, "-") +
      "-" +
      randomUUID().slice(0, 8);
    const dir = path.join(root, run);
    const brief = idea.trim();
    active = run;
    Promise.resolve()
      .then(() => startRun({ idea: brief, run, dir }))
      .catch((error) => {
        const text = error instanceof Error ? error.message : String(error);
        console.error("Factory run failed:", run, text);
        // Initialization can fail before the engine enters its scheduler.
        // Journal that failure too so retry works even after a page refresh.
        try {
          fs.mkdirSync(dir, { recursive: true });
          const log = path.join(dir, "events.jsonl");
          const events = fs.existsSync(log) ? records(log) : [];
          const last = events.at(-1) as { data?: { status?: string } } | undefined;
          if (last?.data?.status !== "failed") {
            const emit = makeEmitter(dir, run);
            if (!events.length) emit("factory", "Factory", "msg", { idea: brief, text: brief });
            emit("factory", "Factory", "msg", { status: "failed", text });
          }
        } catch (journalError) {
          console.error("Cannot record factory failure:", journalError);
        }
      })
      .finally(() => {
        active = undefined;
      });
    res.status(202).json({ runId: run });
  });
  const reviewRoute = app.route("/api/runs/:id/spec-review");
  reviewRoute.all((req, res, next) => {
    const dir = path.join(root, req.params.id);
    if (!safeId.test(req.params.id) ||
        !fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
      return res.sendStatus(404);
    res.locals.runDir = dir;
    res.set("Cache-Control", "no-store");
    next();
  });
  reviewRoute.get((req, res) => {
    const dir = res.locals.runDir;
    // A run waiting for review dies with its process. Journal that, so the
    // dashboard offers Retry run instead of a Review spec button that does nothing.
    if (req.params.id !== active && reviewOrphaned(dir)) {
      const log = path.join(dir, "events.jsonl");
      const events = fs.existsSync(log) ? records(log) : [];
      const last = events.at(-1) as { data?: { status?: string } } | undefined;
      if (last?.data?.status !== "failed")
        makeEmitter(dir, req.params.id)("factory", "Factory", "msg", {
          status: "failed",
          text: "The run stopped while waiting for spec review because the Scramble server restarted. Retry run to start again.",
        });
    }
    res.json({ review: readReview(dir) });
  });
  reviewRoute.post(express.json({ limit: "64kb" }), (req, res) => {
    const origin = req.get("origin");
    if (origin && origin !== "http://" + req.get("host"))
      return res.sendStatus(403);
    if (!req.is("application/json")) return res.sendStatus(415);
    try {
      decideReview(res.locals.runDir, req.body);
      res.sendStatus(204);
    } catch (error) {
      if (error instanceof ReviewConflict)
        return res.status(409).json({ error: error.message });
      if (error instanceof ZodError)
        return res.status(400).json({ error: "Choose a draft and a decision. For revisions, enter 1–8,000 characters of feedback." });
      throw error;
    }
  });
  app.post("/api/ask", express.json({ limit: "64kb" }), async (req, res) => {
    const origin = req.get("origin");
    if (origin && origin !== "http://" + req.get("host"))
      return res.sendStatus(403);
    if (!req.is("application/json")) return res.sendStatus(415);
    const question = req.body?.question;
    if (typeof question !== "string" || !question.trim() || question.length > 4000)
      return res.status(400).json({ error: "Ask a question under 4,000 characters." });
    const history: Turn[] = (Array.isArray(req.body?.history) ? req.body.history : [])
      .filter((t: any) => (t?.role === "user" || t?.role === "assistant") && typeof t.text === "string")
      .slice(-10)
      .map((t: Turn) => ({ role: t.role, text: t.text.slice(0, 2000) }));
    const id = req.body?.run;
    const dir =
      typeof id === "string" && safeId.test(id) &&
      fs.lstatSync(path.join(root, id), { throwIfNoEntry: false })?.isDirectory()
        ? path.join(root, id)
        : latestLog(root) && path.join(root, latestLog(root)!.id);
    const controller = new AbortController();
    res.on("close", () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]);
    try {
      const answer = await ask(dir || undefined, question.trim(), history, signal);
      res.set("Cache-Control", "no-store").json({ answer });
    } catch (error) {
      if (res.headersSent || controller.signal.aborted) return;
      const text = error instanceof Error ? error.message : String(error);
      console.error("Ask failed:", text);
      res.status(502).json({ error: text.slice(0, 400) });
    }
  });
  app.get("/replay", (_req, res) => {
    const log = latestLog(root);
    res.set("Cache-Control", "no-store").json(log ? records(log.file) : []);
  });
  app.get("/events", (req, res) => {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    const after = typeof req.query.after === "string" ? req.query.after : "";
    const [previousId, offset] = (req.get("last-event-id") || after).split("/");
    let id = previousId;
    let count = Number(offset) || 0;
    let modified = -1;
    function tick() {
      try {
        const log = latestLog(root);
        if (log && log.id !== id) journalInterrupted(root, log.id, active);
        if (!log || (id === log.id && modified === log.modified)) return;
        if (id !== log.id) {
          id = log.id;
          count = 0;
        }
        const items = records(log.file);
        for (const item of items.slice(count)) {
          count++;
          res.write(
            "id: " +
              id +
              "/" +
              count +
              "\ndata: " +
              JSON.stringify(item) +
              "\n\n",
          );
        }
        modified = log.modified;
      } catch (error) {
        console.error("Error reading factory events:", error);
        res.end();
      }
    }
    const poll = setInterval(tick, 400);
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 15000);
    res.on("close", () => {
      clearInterval(poll);
      clearInterval(heartbeat);
    });
    tick();
  });
  app.use(express.static(publicDir));
  return app;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const { runFactory } = await import("./engine.js");
  const port = Number(process.env.PORT || 3000);
  // Local by default. A container sets HOST=0.0.0.0, and then a password is
  // required, because anyone who can open the dashboard can start runs.
  const host = process.env.HOST || "127.0.0.1";
  if (!["127.0.0.1", "localhost"].includes(host) && !process.env.SCRAMBLE_PASSWORD)
    throw Error("Set SCRAMBLE_PASSWORD before serving Scramble beyond localhost.");
  createDashboard(
    path.resolve(process.env.RUNS_DIR || "runs"),
    runFactory,
  ).listen(port, host, () =>
    console.log("Dashboard at http://" + host + ":" + port),
  );
}
