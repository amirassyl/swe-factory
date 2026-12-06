import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { reviewSpec } from "./spec-review.js";
import type { Assignment } from "./tools.js";
import { Board, type Actor, type Task } from "./board.js";
import { makeEmitter, type FactoryEvent } from "./events.js";
import { initApp, git } from "./workspace.js";
import { team } from "./roles.js";
import { agentProvider, runAgent } from "./agent.js";
import {
  checkApp,
  suite,
  criteriaSchema,
  draftCriteriaSchema,
  approvalBehaviors,
  featureTests,
  readJson,
  validateHoldout,
  selectorErrors,
  type Finding,
} from "./gates.js";
import { release } from "./release.js";

export interface RunOptions {
  idea: string;
  run: string;
  dir: string;
  onEvent?: (event: FactoryEvent) => void;
  deploy?: boolean;
  github?: boolean;
  signal?: AbortSignal;
  maxCost?: number;
  maxMinutes?: number;
}
export function seedBoard(board: Board) {
  function add(
    id: string,
    title: string,
    role: Task["role"],
    deps: string[],
    files: string[] = [],
  ) {
    board.create({ id, title, role, deps, files, kind: id });
  }
  add(
    "spec",
    "Define the acceptance criteria",
    "PM",
    [],
    ["SPEC.md", "criteria.json", "assumptions.json"],
  );
  add(
    "architecture",
    "Define interfaces and split the implementation",
    "Architect",
    ["spec"],
    ["DESIGN.md"],
  );
  add("design", "Design the interface", "Designer", ["spec"], ["UI.md"]);
  add(
    "holdout",
    "Write independent acceptance scenarios",
    "QA",
    ["architecture"],
    ["holdout.json"],
  );
  add("qa", "Verify the merged application", "QA", [
    "architecture",
    "design",
    "holdout",
  ]);
  add("ux", "Review the rendered interface", "Designer", ["qa"]);
  add("review", "Review correctness and security", "Reviewer", ["qa"]);
  add("ship", "Release the verified application", "Release", ["ux", "review"]);
}
type Runtime = {
  agent: typeof runAgent;
  check: typeof checkApp;
  release: typeof release;
  lint?: typeof selectorErrors;
};
const runtime: Runtime = {
  agent: runAgent,
  check: checkApp,
  release,
  lint: selectorErrors,
};

const REWORKABLE = new Set<Task["kind"]>([
  "architecture",
  "design",
  "holdout",
  "feature",
  "bug",
  "triage",
  "qa",
  "review",
  "ux",
]);

export async function runFactory(
  options: RunOptions,
  services: Runtime = runtime,
) {
  const { idea, run, dir } = options;
  if (
    !idea.trim() ||
    idea.length > 8000 ||
    !/^[a-zA-Z0-9][\w-]{0,119}$/.test(run)
  )
    throw Error("Invalid idea or run ID");
  const provider = agentProvider();
  if (provider === "codex" && options.maxCost !== undefined)
    throw Error(
      "Codex subscription runs do not report USD costs. Use --max-minutes to limit the run, or select FACTORY_PROVIDER=claude for a USD cap.",
    );
  const maxCost = provider === "claude" ? options.maxCost ?? 12 : null;
  const maxMinutes = options.maxMinutes ?? 35;
  if (
    (maxCost !== null && (!Number.isFinite(maxCost) || maxCost <= 0)) ||
    !Number.isFinite(maxMinutes) ||
    maxMinutes <= 0 ||
    maxMinutes > 1440
  )
    throw Error("Invalid run caps");
  fs.mkdirSync(dir, { recursive: true });
  // Exclusive marker prevents two simultaneous callers from reusing an ID.
  fs.writeFileSync(
    path.join(dir, "run.json"),
    // pid lets the dashboard tell a run that is still working from one whose
    // process exited (for example when the server restarted).
    JSON.stringify({ idea, run, provider, maxCost, maxMinutes, pid: process.pid }),
    { flag: "wx" },
  );
  const emit = makeEmitter(dir, run, options.onEvent);
  const board = new Board(dir, emit);
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(Math.ceil(maxMinutes * 60000)),
    ...(options.signal ? [options.signal] : []),
  ]);
  let cost = 0,
    reserved = 0,
    url = "";
  const active = new Map<string, Promise<void>>();
  let failure: unknown;
  const retries = new Map<string, number>();
  const diagnostics = new Map<string, NonNullable<Assignment["diagnosis"]>>();
  const rework = new Map<string, string>();
  let revision = 1;
  let specRevision: Assignment["specRevision"];
  emit("factory", "Factory", "msg", { text: idea, idea, provider });
  const app = initApp(dir, run);
  seedBoard(board);
  function retry(task: Task) {
    const count = (retries.get(task.id) ?? 0) + 1;
    if (count > 3) throw Error("Repair limit reached for " + task.id);
    retries.set(task.id, count);
    task.owner = null;
    board.status(task, "todo");
  }
  function report(actor: Actor, name: string, results: Finding[]) {
    const counts = {
      passed: results.filter((r) => r.passed).length,
      total: results.length,
    };
    emit(actor.name, actor.role, "gate", { name, ...counts });
    return counts;
  }
  async function verify(actor: Actor, task: Task) {
    const unit = await services.check(app, featureTests(app), signal);
    const holdout = await services.check(
      app,
      validateHoldout(app, dir),
      signal,
      path.join(dir, "screen.png"),
    );
    const gateResults = {
      tests: report(actor, "tests", unit),
      holdout: report(actor, "holdout", holdout),
    };
    const failed = [
      ...unit.filter((r) => !r.passed).map((r) => ({ ...r, suite: "feature" as const })),
      ...holdout.filter((r) => !r.passed).map((r) => ({ ...r, suite: "holdout" as const })),
    ];
    if (!failed.length) {
      // Count consecutive failures: a pass earns later repairs a fresh budget.
      retries.delete(task.id);
      return { holdout, gateResults };
    }
    const diagnosis = board.create({
      id: "triage-" + (board.tasks.size + 1),
      title: "Diagnose failed checks for " + [...new Set(failed.map((r) => r.id))].join(", "),
      role: "QA",
      kind: "triage",
      files: [],
      deps: [],
    }, actor);
    // Inspect the failures together: one defect can break several criteria.
    // Error details can contain private selectors and stay off the shared board.
    diagnostics.set(diagnosis.id, { gate: task.id, failures: failed });
    board.depend(task, diagnosis);
    retry(task);
    return null;
  }
  async function mergeRepair(cwd: string, branch: string, written: string[]) {
    const overlaps = (other: Task) => other.files.some((file) => written.includes(file));
    // Other feature branches may merge during the browser checks. Verify against
    // the new HEAD in that case, then fast-forward without yielding to another task.
    for (;;) {
      signal.throwIfAborted();
      const head = git(app, "rev-parse", "HEAD").trim();
      git(cwd, "rebase", head);
      // Use the committed public scenarios even if the repair also edits tests.
      const suites = git(app, "ls-tree", "-rz", "--name-only", head, "--", "tests/")
        .split("\0").filter((file) => file.endsWith(".json"));
      const cases = suites.flatMap((file) =>
        suite.parse(readJson(path.join(app, file))).map((scenario) => ({ file, scenario })),
      );
      if (cases.length) {
        const before = await services.check(app, cases.map((c) => c.scenario), signal);
        if (head !== git(app, "rev-parse", "HEAD").trim()) continue;
        // A sibling repair may still be required for a previously failing check.
        const passing = cases.filter((_, i) => before[i].passed);
        if (passing.length) {
          const after = await services.check(cwd, passing.map((c) => c.scenario), signal);
          if (head !== git(app, "rev-parse", "HEAD").trim()) continue;
          const regressions = after.flatMap((finding, i) => {
            if (finding.passed) return [];
            const step = finding.failedStep ? " at " + JSON.stringify(finding.failedStep.action) : "";
            return [(passing[i].file + ": " + finding.title + step).slice(0, 500)];
          });
          if (regressions.length) {
            const prior = [...board.tasks.values()]
              .filter((t) => t.kind === "bug" && t.status === "done" && overlaps(t))
              .slice(-3).reverse().map((t) => t.id + ": " + t.title.slice(0, 300));
            throw Error([
              "Preserve these previously passing public checks while repairing this ticket:",
              ...regressions.slice(0, 8),
              ...(regressions.length > 8 ? [String(regressions.length - 8) + " more failing checks."] : []),
              ...(prior.length ? ["Earlier repairs on these files:", ...prior] : []),
            ].join("\n"));
          }
        }
      }
      signal.throwIfAborted();
      git(app, "merge", "--ff-only", branch);
      return;
    }
  }
  async function perform(actor: Actor, task: Task, budget?: number) {
    // Each writing role gets an immutable base and a separate index. Git
    // commits and merges below are synchronous, serializing the merge queue.
    const base = git(app, "rev-parse", "HEAD");
    let cwd = app;
    const branch =
      task.kind === "spec" ? "spec-draft-" + revision : "task-" + task.id;
    const worktree = task.files.some((f) => f !== "holdout.json");
    if (worktree) {
      cwd = path.join(dir, "worktrees", task.id);
      fs.mkdirSync(path.dirname(cwd), { recursive: true });
      // -B: a task sent back for rework starts again from a fresh branch.
      git(app, "worktree", "add", "-B", branch, cwd, "HEAD");
    }
    try {
      const verified = task.kind === "qa" ? await verify(actor, task) : undefined;
      if (verified === null) return;
      const outcome = await services.agent({
        actor,
        task,
        board,
        app,
        cwd,
        dir,
        idea,
        budget,
        gateResults: verified?.gateResults,
        diagnosis: diagnostics.get(task.id),
        rework: rework.get(task.id),
        ...(task.kind === "spec" ? { specRevision } : {}),
        signal,
      });
      if (outcome.cost !== null) cost += outcome.cost;
      signal.throwIfAborted();
      if (maxCost !== null && cost > maxCost) throw Error("Cost cap reached");
      const required = task.kind === "bug" ? [] : task.files;
      if (required.some((f) => !outcome.written.includes(f)))
        throw Error("Missing assigned artifacts for " + task.id);
      if (task.kind === "triage" && !outcome.created)
        throw Error("QA diagnosis produced no scoped repair");
      if (task.kind === "bug" && !outcome.written.length)
        throw Error("Repair produced no changes");
      if (
        task.kind === "architecture" &&
        (outcome.created < 2 ||
          ![...board.tasks.values()].some((t) =>
            t.files.includes("public/index.html"),
          ))
      )
        throw Error(
          "Architecture must assign at least two features and an entry point",
        );
      if (task.kind === "spec") {
        const criteria = draftCriteriaSchema.parse(
          readJson(path.join(cwd, "criteria.json")),
        );
        const assumptions = z
          .array(z.string().trim().min(1))
          .parse(readJson(path.join(cwd, "assumptions.json")));
        const draft = {
          revision,
          request: idea,
          behaviors: approvalBehaviors(criteria),
          assumptions,
        };
        board.status(task, "review");
        const decisionPending = reviewSpec(dir, draft, signal);
        emit(actor.name, actor.role, "gate", { name: "spec-review", ...draft });
        const decision = await decisionPending;
        signal.throwIfAborted();
        if (decision.action === "revise") {
          specRevision = {
            previousSpec: fs.readFileSync(path.join(cwd, "SPEC.md"), "utf8"),
            behaviors: draft.behaviors,
            assumptions,
            feedback: decision.feedback,
          };
          revision++;
          task.owner = null;
          task.artifacts = [];
          board.status(task, "todo");
          return;
        }
      }
      if (task.kind === "holdout") {
        // A broken check suite goes back to its author with the reason,
        // instead of stopping the run or failing a working app later.
        let problem: string | undefined;
        try {
          const errors = await (services.lint?.(validateHoldout(app, dir), signal) ?? []);
          if (errors.length)
            problem =
              "These checks cannot run (invalid selectors or scripts that do not compile). Rewrite them and keep the same intent:\n" +
              errors.join("\n");
        } catch (error) {
          if (signal.aborted) throw error;
          problem = String(error instanceof Error ? error.message : error);
        }
        if (problem) {
          rework.set(task.id, problem);
          emit(actor.name, actor.role, "msg", {
            text: "Rewriting hidden checks that could not run.",
          });
          retry(task);
          return;
        }
        rework.delete(task.id);
      }
      if (task.kind === "feature" || task.kind === "bug") {
        for (const name of outcome.written.filter((n) =>
          n.startsWith("tests/"),
        )) {
          const tests = suite.parse(readJson(path.join(cwd, name)));
          // A test that cannot run is sent back now, not found later by QA.
          const errors = await (services.lint?.(tests, signal) ?? []);
          if (errors.length)
            throw Error(
              name + " has checks that cannot run. Fix them:\n" + errors.join("\n"),
            );
        }
      }
      if ((task.kind === "review" || task.kind === "ux") && outcome.created) {
        retry(task);
        return;
      }
      if (
        ["qa", "review", "ux"].includes(task.kind) &&
        base !== git(app, "rev-parse", "HEAD")
      ) {
        task.owner = null;
        board.status(task, "todo");
        return;
      }
      if (task.kind === "ship") {
        const results = await verify(actor, task);
        if (!results) return;
        const shipped = await services.release(
          app,
          run,
          !!options.deploy,
          !!options.github,
          signal,
        );
        url = shipped.url;
        const criteria = criteriaSchema
          .parse(readJson(path.join(app, "criteria.json")))
          .map((c) => ({
            ...c,
            test: results.holdout
              .filter((r) => r.id === c.id)
              .map((r) => r.title)
              .join(", "),
            passed: results.holdout.filter((r) => r.id === c.id).every((r) => r.passed),
          }));
        emit(actor.name, actor.role, "ship", { ...shipped, criteria });
      }
      if (task.status !== "review") board.status(task, "review");
      if (worktree) {
        git(cwd, "add", "--", ...outcome.written);
        if (!git(cwd, "diff", "--cached", "--stat").trim())
          throw Error("No file changes for " + task.id);
        git(cwd, "commit", "-m", task.title);
        if (task.kind === "bug") {
          await mergeRepair(cwd, branch, outcome.written);
          for (const gate of ["qa", "ux", "review"]) {
            const check = board.require(gate);
            if (check.status === "done") {
              check.owner = null;
              board.status(check, "todo");
            }
          }
        } else {
          git(cwd, "rebase", "main");
          git(app, "merge", "--ff-only", branch);
        }
      }
      task.artifacts = outcome.written;
      rework.delete(task.id);
      board.status(task, "done");
    } catch (error) {
      // No dead ends: a build task that errors or reports itself blocked goes
      // back to its author with the reason, within the usual retry limit.
      // Only the spec can stop a run (an idea the factory cannot build), plus
      // cancellation, the cost cap and an exhausted retry limit.
      const reason = String(error instanceof Error ? error.message : error);
      if (
        signal.aborted ||
        !REWORKABLE.has(task.kind) ||
        /^(Cost cap reached|Repair limit reached)/.test(reason)
      )
        throw error;
      rework.set(task.id, reason);
      emit(actor.name, actor.role, "msg", {
        text: "Sent back for another attempt: " + reason.slice(0, 200),
      });
      retry(task);
    } finally {
      if (worktree) git(app, "worktree", "remove", "--force", cwd);
    }
  }
  try {
    while (board.require("ship").status !== "done") {
      signal.throwIfAborted();
      if (failure) throw failure;
      for (const actor of team) {
        if (active.has(actor.name)) continue;
        const remaining =
          maxCost === null ? Infinity : maxCost - cost - reserved;
        if (remaining < 0.01) break;
        const task = board.claim(actor);
        if (!task) continue;
        const budget =
          maxCost === null
            ? undefined
            : Math.min(3, remaining / (active.size === 0 ? 2 : 1));
        reserved += budget ?? 0;
        const job = perform(actor, task, budget)
          .catch((error) => {
            board.status(task, "blocked");
            if (!failure) failure = error;
            controller.abort(error);
          })
          .finally(() => {
            reserved -= budget ?? 0;
            active.delete(actor.name);
          });
        active.set(actor.name, job);
      }
      if (!active.size)
        throw Error(
          maxCost !== null && cost + 0.01 >= maxCost
            ? "Cost cap reached"
            : "No eligible task; board is blocked",
        );
      await Promise.race(active.values());
    }
    return { url, cost: maxCost === null ? null : cost, provider };
  } catch (error) {
    controller.abort(error);
    await Promise.allSettled(active.values());
    emit("factory", "Factory", "msg", {
      text: String(failure ?? error),
      status: "failed",
    });
    throw failure ?? error;
  }
}
