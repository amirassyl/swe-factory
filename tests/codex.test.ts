import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runAgent } from "../src/agent.js";
import { Board } from "../src/board.js";

test("Codex calls the assigned tools over stdio and writes only validated artifacts", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-codex-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const executable = path.join(dir, "codex");
  const fixture = fs.readFileSync(
    new URL("./fixtures/codex-server.mjs", import.meta.url),
    "utf8",
  );
  fs.writeFileSync(executable, "#!/usr/bin/env node\n" + fixture, {
    mode: 0o700,
  });
  fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
  const oldBin = process.env.FACTORY_CODEX_BIN;
  const oldProvider = process.env.FACTORY_PROVIDER;
  t.after(() => {
    for (const [key, value] of Object.entries({
      FACTORY_CODEX_BIN: oldBin,
      FACTORY_PROVIDER: oldProvider,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.FACTORY_PROVIDER;
  process.env.FACTORY_CODEX_BIN = executable;
  fs.writeFileSync(path.join(dir, "holdout.json"), "private");
  const board = new Board(dir, () => {});
  const task = board.create({
    id: "feature",
    title: "Write notes module",
    role: "Engineer",
    deps: [],
    files: ["public/notes.js"],
    kind: "feature",
  });
  const assignment = {
    actor: { name: "eng-1", role: "Engineer" as const },
    task,
    board,
    cwd: dir,
    dir,
    app: dir,
    idea: "notes",
    signal: AbortSignal.timeout(10000),
  };
  const result = await runAgent(assignment);
  assert.deepEqual(result.written, ["public/notes.js"]);
  assert.equal(
    fs.readFileSync(path.join(dir, "public/notes.js"), "utf8"),
    "export const notes = [];",
  );
  const spec = board.create({
    id: "spec",
    title: "Define notes requirements",
    role: "PM",
    deps: [],
    files: ["SPEC.md", "criteria.json", "assumptions.json"],
    kind: "spec",
  });
  const pmResult = await runAgent({
    ...assignment,
    actor: { name: "pm", role: "PM" },
    task: spec,
  });
  assert.deepEqual(pmResult.written, [
    "SPEC.md",
    "criteria.json",
    "assumptions.json",
  ]);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(dir, "assumptions.json"), "utf8")),
    ["Notes are private to this browser."],
  );
  assert.match(
    fs.readFileSync(path.join(dir, "SPEC.md"), "utf8"),
    /AC-1.*After reloading, the saved note is visible/,
  );
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(dir, "criteria.json"), "utf8"))[0]
      .title,
    "A saved note survives reload.",
  );
  const ux = board.create({
    id: "ux",
    title: "Review interaction",
    role: "Designer",
    kind: "ux",
    deps: [],
    files: [],
  });
  fs.writeFileSync(
    path.join(dir, "public/index.html"),
    `<button onclick="this.textContent='Submitted'">Send</button>`,
  );
  await runAgent({
    ...assignment,
    signal: AbortSignal.timeout(30000),
    actor: { name: "designer", role: "Designer" },
    task: ux,
  });
  assert.ok(
    !board.messages.some((message) => message.text === "premature observation"),
  );
});
