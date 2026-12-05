import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { journalInterrupted } from "../src/server.js";

test("a run whose process exited mid-flight is journalled as stopped once", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-interrupted-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  // A pid that belonged to a process which has already exited.
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  const write = (id: string, pid: number, events: object[]) => {
    fs.mkdirSync(path.join(root, id));
    fs.writeFileSync(path.join(root, id, "run.json"), JSON.stringify({ run: id, pid }));
    fs.writeFileSync(
      path.join(root, id, "events.jsonl"),
      events.map((e) => JSON.stringify(e) + "\n").join(""),
    );
  };
  write("stuck", dead, [{ type: "task", data: { status: "claimed" } }]);
  write("shipped", dead, [{ type: "ship", data: {} }]);
  write("mine", process.pid, [{ type: "task", data: {} }]);
  assert.equal(journalInterrupted(root, "stuck"), true);
  assert.equal(journalInterrupted(root, "stuck"), false);
  assert.equal(journalInterrupted(root, "shipped"), false);
  assert.equal(journalInterrupted(root, "mine"), false);
  const last = fs.readFileSync(path.join(root, "stuck", "events.jsonl"), "utf8").trim().split("\n").at(-1)!;
  assert.equal(JSON.parse(last).data.status, "failed");
});
