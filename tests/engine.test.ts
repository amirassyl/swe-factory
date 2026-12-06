import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { decideReview, readReview } from "../src/spec-review.js";
import { runFactory } from "../src/engine.js";
import { Board } from "../src/board.js";
import { taskTools, type Assignment } from "../src/tools.js";
import { buildFile } from "../src/workspace.js";
import type { FactoryEvent } from "../src/events.js";

const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), "swe-factory-test-"));
test("agents can only read project artifacts and write owned files", async () => {
  const dir = temp();
  try {
    const board = new Board(dir, () => {});
    const task = board.create({
      id: "f",
      title: "Example",
      role: "Engineer",
      kind: "feature",
      files: ["public/main.js"],
      deps: [],
    });
    const { tools } = taskTools({
      actor: { name: "eng-1", role: "Engineer" },
      task,
      board,
      app: dir,
      cwd: dir,
      dir,
      idea: "test",
      budget: 1,
      signal: new AbortController().signal,
    });
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.name === name)!.handler(args, {});
    assert(!tools.some((t) => t.name === "board_create"));
    for (const name of [
      "../outside",
      "holdout.json",
      ".git/config",
      "package.json",
    ])
      await assert.rejects(() => call("read_file", { name }));
    for (const name of ["public/../SPEC.md", "tests/no.json", "holdout.json"])
      await assert.rejects(() => call("write_file", { name, content: "bad" }));
    assert.equal(buildFile("src/worker.js"), true);
    await call("write_file", { name: "public/main.js", content: "ok" });
    assert.equal(
      fs.readFileSync(path.join(dir, "public/main.js"), "utf8"),
      "ok",
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler revises the spec before architecture, merges work, and rechecks repairs", async () => {
  const dir = temp();
  const events: FactoryEvent[] = [];
  let checks = 0,
    reviewCalls = 0,
    active = 0,
    peak = 0,
    shipAttempts = 0,
    specAttempts = 0,
    holdoutAttempts = 0,
    cssAttempts = 0,
    repairAttempts = 0;
  const suites = [
    {
      criterion: "AC-1",
      title: "Shows the notes",
      steps: [{ action: "text", selector: "main", value: "Notes" }],
    },
  ];
  const files: Record<string, string> = {
    "criteria.json": JSON.stringify([{ id: "AC-1", title: "Displays notes", outcomes: ["Displays notes"] },
      { id: "AC-2", title: "Shows the heading", outcomes: ["Shows the heading"] }]),
    "assumptions.json": '["Notes stay on one device."]',
    "holdout.json": JSON.stringify([
      { ...suites[0], outcome: "Displays notes" },
      { criterion: "AC-2", title: "Notes heading", outcome: "Shows the heading",
        steps: [{ action: "visible", selector: "main" }] },
    ]),
    "public/index.html": "<main>Notes</main>",
    "public/consumer.js": "export {};",
    "tests/consumer.json": JSON.stringify([{ ...suites[0], title: "Consumer reads the shared heading" }]),
    "public/style.css": "main{color:black}",
    "tests/ui.json": JSON.stringify(suites),
    "tests/style.json": JSON.stringify(suites),
  };
  async function agent(a: Assignment) {
    const { tools, written, made } = taskTools(a);
    const call = (name: string, args: Record<string, unknown>) =>
      tools.find((t) => t.name === name)!.handler(args, {});
    if (a.task.kind === "spec") {
      specAttempts++;
      if (specAttempts === 2) {
        assert.equal(a.specRevision?.feedback, "Keep notes on one device.");
        assert.match(a.specRevision?.previousSpec ?? "", /Sync notes/);
      }
    } else {
      assert.equal(readReview(dir)?.status, "approve");
    }
    if (a.task.kind === "architecture") {
      assert.equal(
        fs.readFileSync(path.join(a.cwd, "SPEC.md"), "utf8"),
        "Keep notes on one device.",
      );
      for (const [name, files] of [
        ["ui", ["public/index.html", "tests/ui.json"]],
        ["css", ["public/style.css", "tests/style.json"]],
      ])
        await call("board_create", { title: "Implement " + name, files });
      const consumer = { title: "Integrate UI", files: ["public/consumer.js", "tests/consumer.json"] };
      await assert.rejects(call("board_create", { ...consumer, dependsOn: ["qa"] }), /previously assigned/);
      await call("board_create", { ...consumer, dependsOn: [made[0].id] });
    }
    // A blocked or failing build task is sent back with the reason instead
    // of stopping the run; worktree tasks restart from a fresh branch.
    if (a.task.kind === "holdout" && ++holdoutAttempts === 1)
      throw Error("QA blocked: the runner cannot answer confirm dialogs");
    if (a.task.kind === "holdout")
      assert.match(a.rework ?? "", /cannot answer confirm dialogs/);
    if (a.task.title === "Implement css" && ++cssAttempts === 1) {
      await call("write_file", { name: "public/style.css", content: "half done" });
      throw Error("Missing assigned artifacts for " + a.task.id);
    }
    if (a.task.title === "Implement css")
      assert.match(a.rework ?? "", /Missing assigned artifacts/);
    if (a.task.kind === "feature") {
      if (a.task.title === "Integrate UI")
        assert.equal(fs.readFileSync(path.join(a.cwd, "public/index.html"), "utf8"), files["public/index.html"]);
      active++;
      peak = Math.max(active, peak);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
    }
    if (a.task.kind === "qa")
      assert.deepEqual(a.gateResults, { tests: { passed: 3, total: 3 }, holdout: { passed: 2, total: 2 } });
    if (a.task.kind === "triage") {
      assert.deepEqual(a.diagnosis?.failures.map((f) => f.suite), ["holdout", "holdout"]);
      assert.deepEqual(a.diagnosis?.failures.map((f) => f.id), ["AC-1", "AC-2"]);
      const assign = (files: string[]) => call("board_create", { title: "Repair the notes display", files });
      await assert.rejects(() => assign(["public/index.html"]), /inspected/);
      for (const name of ["public/index.html", "public/style.css", "tests/ui.json"])
        await call("read_file", { name });
      await assert.rejects(() => assign(["tests/consumer.json"]), /inspected/);
      await assert.rejects(() => assign(["public/index.html", "public/style.css"]), /per affected feature/);
      await assign(["public/index.html"]);
    }
    if (a.task.kind === "bug") {
      repairAttempts++;
      assert.deepEqual(a.task.files, ["public/index.html"]);
      if (repairAttempts === 3) {
        assert.match(a.rework ?? "", /tests\/consumer.json/);
        assert.match(a.rework ?? "", /Consumer reads the shared heading/);
        assert.match(a.rework ?? "", /Repair the notes display/);
        assert.doesNotMatch(a.rework ?? "", /Notes heading/); // Private holdout.
      }
      await assert.rejects(() => call("write_file", { name: "tests/ui.json", content: "[]" }));
      await assert.rejects(() => call("write_file", { name: "public/style.css", content: "" }));
    }
    if (a.task.kind === "review") reviewCalls++;
    if (a.task.kind === "ship") shipAttempts++;
    for (const name of a.task.files) {
      if (a.task.kind === "bug" && name !== "public/index.html") continue;
      if (a.task.kind === "spec" && name === "SPEC.md") {
        await call("write_file", {
          name,
          content: specAttempts === 1 ? "Sync notes." : "Keep notes on one device.",
        });
        continue;
      }
      if (name === "assumptions.json" && specAttempts === 1) {
        await call("write_file", { name, content: '["Notes sync across devices."]' });
        continue;
      }
      await call("write_file", {
        name,
        content:
          a.task.kind === "bug"
            ? (repairAttempts === 2 ? "<main>Lost the heading</main>" : files[name]) +
              "\n<!-- fix " + a.task.id + " -->"
            : files[name] ?? a.task.title,
      });
    }
    return { written: [...written], created: made.length, cost: 0.01 };
  }
  try {
    const result = await runFactory(
      {
        idea: "Notes",
        dir,
        run: "test-run",
        signal: AbortSignal.timeout(20000),
        onEvent: (e) => {
          events.push(e);
          if (e.type !== "gate" || e.data.name !== "spec-review") return;
          const draft = readReview(dir)!;
          assert.equal(draft.status, "pending");
          assert.equal(draft.request, "Notes");
          assert.deepEqual(draft.behaviors, ["AC-1 · Displays notes", "AC-2 · Shows the heading"]);
          const first = draft.revision === 1;
          assert.deepEqual(draft.assumptions, [
            first ? "Notes sync across devices." : "Notes stay on one device.",
          ]);
          assert(!events.some(
            (event) => event.role === "Architect" && event.data.status === "claimed",
          ));
          const decision = first
            ? { action: "revise", feedback: "Keep notes on one device." }
            : { action: "approve" };
          decideReview(dir, { revision: draft.revision, ...decision });
        },
      },
      {
        agent,
        check: async (app, tests, _signal, screenshot) => {
          const lostHeading = fs.readFileSync(path.join(app, "public/index.html"), "utf8").includes("Lost the heading");
          if (app === path.join(dir, "app")) assert.equal(lostHeading, false, "regressing patch reached main");
          if (screenshot) checks++;
          return tests.map((t) => ({
            id: t.criterion,
            title: t.title,
            passed: !(lostHeading && t.title === "Consumer reads the shared heading") && !(
              screenshot &&
              (checks === 1 || (shipAttempts === 1 && checks === 3))
            ),
          }));
        },
        release: async () => ({ url: "/preview/test-run/", pr: undefined }),
      },
    );
    assert.equal(result.url, "/preview/test-run/");
    assert.equal(holdoutAttempts, 2);
    assert.equal(cssAttempts, 2);
    assert.equal(repairAttempts, 3);
    const transfers = events.filter((e) => e.type === "handoff");
    const toArchitect = transfers.filter((e) => e.data.from === "pm" && e.data.to === "architect");
    assert.equal(toArchitect.length, 1);
    assert.equal(toArchitect[0].data.taskId, "spec");
    assert.equal(toArchitect[0].run, "test-run");
    assert(transfers.some((e) => e.data.from === "architect" && e.data.to === "eng-1"));
    assert(transfers.some((e) => e.data.from === "eng-1" && e.data.to === "qa"));
    assert(transfers.every((e) => typeof e.data.eventId === "string" && e.data.from !== e.data.to));
    assert.equal(new Set(transfers.map((e) => e.data.eventId)).size, transfers.length);
    assert.equal(specAttempts, 2);
    assert.equal(peak, 2);
    assert.equal(reviewCalls, 2);
    assert.equal(shipAttempts, 2);
    const board = JSON.parse(
      fs.readFileSync(path.join(dir, "board.json"), "utf8"),
    );
    assert.equal(board.filter((t) => t.kind === "triage").length, 2);
    assert.equal(board.filter((t) => t.kind === "bug").length, 2);
    assert(board.every((t) => t.status === "done"));
    assert.equal(events.filter((e) => e.type === "ship").length, 1);
    assert(events.some((e) => e.type === "gate" && e.data.passed === 0));
    assert(!fs.existsSync(path.join(dir, "app", "holdout.json")));
    await assert.rejects(
      () => runFactory({ idea: "again", dir, run: "test-run" }),
      /EEXIST/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
