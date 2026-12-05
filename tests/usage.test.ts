import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runFactory } from "../src/engine.js";

test("subscription runs reject dollar limits and Claude reserves a dollar budget", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "factory-usage-"));
  const oldProvider = process.env.FACTORY_PROVIDER;
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    if (oldProvider === undefined) delete process.env.FACTORY_PROVIDER;
    else process.env.FACTORY_PROVIDER = oldProvider;
  });

  delete process.env.FACTORY_PROVIDER;
  const base = { idea: "Notes", run: "usage", dir: path.join(root, "usage") };
  await assert.rejects(runFactory({ ...base, maxCost: 1 }), /Codex.*USD/);
  assert.deepEqual(readdirSync(root), []);

  for (const provider of ["codex", "claude"] as const) {
    process.env.FACTORY_PROVIDER = provider;
    const dir = path.join(root, provider);
    const maxCost = provider === "codex" ? undefined : 2;
    const result = runFactory(
      { ...base, dir, maxCost },
      {
        async agent(assignment) {
          assert.equal(assignment.budget, provider === "codex" ? undefined : 1);
          throw Error("test finished at first assignment");
        },
        async check() {
          throw Error("unexpected QA gate");
        },
        async release() {
          throw Error("unexpected release");
        },
      },
    );
    await assert.rejects(result, /test finished at first assignment/);
    const meta = JSON.parse(readFileSync(path.join(dir, "run.json"), "utf8"));
    assert.equal(meta.provider, provider);
    assert.equal(meta.maxCost, maxCost ?? null);
    const first = JSON.parse(
      readFileSync(path.join(dir, "events.jsonl"), "utf8").split("\n")[0],
    );
    assert.equal(first.data.provider, provider);
  }
});
