import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { once } from "node:events";
import { createDashboard } from "../src/server.js";
import { readReview, reviewSpec } from "../src/spec-review.js";

test("dashboard decisions apply once to the exact draft, including after revision", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-review-"));
  const dir = path.join(root, "one");
  fs.mkdirSync(dir);
  const controller = new AbortController();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = createDashboard(root, async () => {}).listen(0, "127.0.0.1");
  t.after(() => { server.close(); controller.abort(); });
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = `http://127.0.0.1:${addr.port}/api/runs/one/spec-review`;
  const post = (body: unknown, origin = new URL(url).origin) => fetch(url, {
    method: "POST", headers: { "content-type": "application/json", origin },
    body: JSON.stringify(body)
  });
  assert.deepEqual(await (await fetch(url)).json(), { review: null });
  const draft = { revision: 1, request: "Save notes", behaviors: ["Save a note"], assumptions: ["Local only"] };
  const first = reviewSpec(dir, draft, controller.signal);
  assert.deepEqual(await (await fetch(url)).json(), { review: { ...draft, status: "pending" } });
  const approve = { revision: 1, action: "approve" };
  assert.equal((await post(approve, "https://elsewhere.example")).status, 403);
  assert.equal((await post({ revision: 1, action: "revise", feedback: " " })).status, 400);
  const revise = { revision: 1, action: "revise", feedback: "Sync notes across devices." };
  assert.equal((await post(revise)).status, 204);
  assert.deepEqual(await first, revise);
  const second = reviewSpec(dir, { ...draft, revision: 2, assumptions: [] }, controller.signal);
  assert.equal((await post(approve)).status, 409);
  const results = await Promise.all([post({ ...approve, revision: 2 }), post({ ...approve, revision: 2 })]);
  assert.deepEqual(results.map(r => r.status).sort(), [204, 409]);
  assert.deepEqual(await second, { ...approve, revision: 2 });
  const third = reviewSpec(dir, { ...draft, revision: 3 }, controller.signal);
  controller.abort();
  await assert.rejects(third);
  assert.equal(readReview(dir), null);
});

test("an interrupted review cannot accept a decision after its process exits", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { decideReview, ReviewConflict } = await import("../src/spec-review.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-interrupted-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const owner = spawnSync(process.execPath, ["-e", ""]);
  assert.equal(owner.status, 0);
  fs.writeFileSync(path.join(dir, "spec-review.json"), JSON.stringify({
    revision: 1, request: "Notes", behaviors: ["Save"], assumptions: [], ownerPid: owner.pid
  }));
  assert.equal(readReview(dir), null);
  assert.throws(() => decideReview(dir, { revision: 1, action: "approve" }), ReviewConflict);
});
