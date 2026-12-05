import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCodexRole } from "../src/agent.js";
import { Board, type Draft } from "../src/board.js";
import { taskTools, type Assignment } from "../src/tools.js";

function role(
  t: TestContext,
  kind: Draft["kind"],
  role: Draft["role"],
  files: string[],
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-role-retry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const board = new Board(dir, () => {});
  const task = board.create({
    id: kind,
    kind,
    role,
    title: kind,
    files,
    deps: [],
  });
  const controller = new AbortController();
  const a: Assignment = {
    actor: { name: role, role },
    task,
    board,
    app: dir,
    cwd: dir,
    dir,
    idea: "Notes",
    signal: controller.signal,
  };
  return { a, session: taskTools(a), controller };
}
type Tools = ReturnType<typeof taskTools>["tools"];
function invoke(tools: Tools, name: string, args: Record<string, unknown>) {
  return tools.find((t) => t.name === name)!.handler(args, {});
}

test("incomplete architecture continues with saved design and existing feature assignments", async (t) => {
  const { a, session } = role(t, "architecture", "Architect", ["DESIGN.md"]);
  for (const id of ["design", "qa"])
    a.board.create({
      id,
      title: id,
      role: "Designer",
      deps: [],
      files: [],
      kind: id,
    });
  const task = {
    title: "Build index",
    files: ["public/index.html", "tests/index.json"],
  };
  let calls = 0;
  await runCodexRole(a, session, "role", async (_a, tools, _sys, prompt) => {
    const state = JSON.parse(prompt);
    if (++calls === 1) {
      assert.deepEqual(state.savedArtifacts, []);
      await invoke(tools, "write_file", {
        name: "DESIGN.md",
        content: "Original design",
      });
      await invoke(tools, "board_create", task);
    } else {
      assert.deepEqual(state.savedArtifacts, ["DESIGN.md"]);
      assert.deepEqual(
        state.existingAssignments.map((t) => t.title),
        [task.title],
      );
      assert(
        !state.requiredActions.some(
          (s) => s.includes("write_file") || s.includes("public/index.html"),
        ),
      );
      await assert.rejects(
        () =>
          invoke(tools, "write_file", {
            name: "DESIGN.md",
            content: "overwritten",
          }),
        /already saved/,
      );
      await assert.rejects(
        () => invoke(tools, "board_create", task),
        /already exists/,
      );
      await invoke(tools, "board_create", {
        title: "Persistence",
        files: ["public/store.js", "tests/store.json"],
      });
    }
  });
  assert.equal(calls, 2);
  assert.equal(session.made.length, 2);
  assert.equal(
    fs.readFileSync(path.join(a.dir, "DESIGN.md"), "utf8"),
    "Original design",
  );
});

test("no-action reviews stop after one retry; explicit blockers and cancellation stop immediately", async (t) => {
  const { a, session, controller } = role(t, "review", "Reviewer", []);
  let calls = 0;
  await assert.rejects(
    runCodexRole(a, session, "role", async () => {
      calls++;
    }),
    /Incomplete review.*read_file/,
  );
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(
    runCodexRole(a, session, "role", async (_a, tools) => {
      calls++;
      await invoke(tools, "board_update", {
        artifacts: [],
        blocked: "Cannot verify input",
      });
    }),
    /blocked: Cannot verify input/,
  );
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(
    runCodexRole(a, taskTools(a), "role", async () => {
      calls++;
      controller.abort(new Error("Deadline reached"));
    }),
    /Deadline reached/,
  );
  assert.equal(calls, 1);
});

test("release handoff requires the board status and a team message across turns", async (t) => {
  const { a, session } = role(t, "ship", "Release", []);
  let calls = 0;
  await runCodexRole(a, session, "role", async (_a, tools, _s, prompt) => {
    const actions = JSON.parse(prompt).requiredActions.join(" ");
    if (++calls === 1) {
      assert.match(actions, /board_list/);
      await invoke(tools, "board_list", {});
    } else {
      assert.doesNotMatch(actions, /board_list/);
      assert.match(actions, /channel_post/);
      await invoke(tools, "channel_post", { text: "Board review complete." });
    }
  });
  assert.equal(calls, 2);
});

test("both attempts share a single tool-call allowance", async (t) => {
  const { a, session } = role(t, "design", "Designer", ["UI.md"]);
  let attempts = 0;
  await assert.rejects(
    runCodexRole(a, session, "role", async (_a, tools) => {
      if (++attempts === 1) {
        for (let i = 0; i < 47; i++) await invoke(tools, "board_list", {});
        return;
      }
      await invoke(tools, "board_list", {});
      await invoke(tools, "write_file", {
        name: "UI.md",
        content: "Over budget",
      });
    }),
    /tool-call limit/,
  );
  assert.equal(attempts, 2);
  assert(!fs.existsSync(path.join(a.dir, "UI.md")));
});
