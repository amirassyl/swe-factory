import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Board } from "../src/board.js";
import { runCodexRole } from "../src/agent.js";
import { taskTools, type Assignment } from "../src/tools.js";

test("review requires the spec and full merged implementation, including after repairs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-code-review-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sources = ["public/index.html", "public/styles.css", "public/js/app.js", "src/worker.js"];
  for (const name of ["SPEC.md", "criteria.json", "tests/app.json", ...sources]) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "contents of " + name);
  }
  const board = new Board(dir, () => {});
  const task = board.create({
    id: "review", title: "Review", role: "Reviewer", kind: "review", files: [], deps: [],
  });
  const assignment: Assignment = {
    idea: "Notes", actor: { name: "reviewer", role: "Reviewer" },
    task, board, dir, app: dir, cwd: dir, signal: new AbortController().signal,
  };
  const partial = taskTools(assignment);
  await assert.rejects(
    runCodexRole(assignment, partial, "review", async (_a, tools) => {
      const read = tools.find((tool) => tool.name === "read_file")!;
      await read.handler({ name: "public/styles.css" }, {});
      await read.handler({ name: "tests/app.json" }, {});
    }),
    /Incomplete review.*SPEC.md.*public\/js\/app.js.*src\/worker.js/,
  );

  await runCodexRole(assignment, partial, "review", async (_a, tools) => {
    const read = tools.find((tool) => tool.name === "read_file")!;
    await assert.rejects(read.handler({ name: "SPEC.md", related: ["holdout.json"] }, {}));
    assert.ok(partial.reviewPending.has("SPEC.md"));
    const result = await read.handler(
      { name: "SPEC.md", related: ["criteria.json", ...sources] }, {},
    );
    assert.match(JSON.stringify(result.content), /contents of src\/worker.js/);
  });

  fs.writeFileSync(path.join(dir, "src/worker.js"), "repaired Worker");
  const reReview = taskTools(assignment);
  await assert.rejects(
    runCodexRole(assignment, reReview, "review", async () => {}),
    /Incomplete review.*src\/worker.js/,
  );
});
