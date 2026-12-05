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
  const result = await runAgent({
    actor: { name: "eng-1", role: "Engineer" },
    task,
    board,
    cwd: dir,
    dir,
    app: dir,
    idea: "notes",
    signal: AbortSignal.timeout(10000),
  });
  assert.deepEqual(result.written, ["public/notes.js"]);
  assert.equal(
    fs.readFileSync(path.join(dir, "public/notes.js"), "utf8"),
    "export const notes = [];",
  );
});
