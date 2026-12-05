import express from "express";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { ZodError } from "zod";
import { decideReview, readReview, ReviewConflict } from "./spec-review.js";
import { makeEmitter } from "./events.js";
import { previews } from "./preview.js";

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

export function createDashboard(
  root: string,
  startRun: StartRun,
  publicDir = path.resolve("public"),
  openWorker = async (dir: string) =>
    (await import("./worker.js")).openWorker(dir),
) {
  const app = express();
  let active: string | undefined;
  app.disable("x-powered-by");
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
  reviewRoute.get((_req, res) => {
    res.json({ review: readReview(res.locals.runDir) });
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
  createDashboard(
    path.resolve(process.env.RUNS_DIR || "runs"),
    runFactory,
  ).listen(port, "127.0.0.1", () =>
    console.log("Dashboard at http://127.0.0.1:" + port),
  );
}
