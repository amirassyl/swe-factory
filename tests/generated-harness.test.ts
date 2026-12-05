import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initApp } from "../src/workspace.js";

test("a fresh generated app runs its own browser test with its declared dependencies", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "factory-harness-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = initApp(dir, "browser-check");
  const manifest = JSON.parse(await readFile(path.join(app, "package.json"), "utf8"));
  for (const name of Object.keys(manifest.devDependencies)) {
    const target = path.join(app, "node_modules", name);
    await mkdir(path.dirname(target), { recursive: true });
    await symlink(path.resolve(import.meta.dirname, "../node_modules", name), target, "dir");
  }
  await writeFile(path.join(app, "public/index.html"), '<label>Title<input></label>');
  await mkdir(path.join(app, "tests"));
  await writeFile(path.join(app, "tests/editor.json"), JSON.stringify([{
    criterion: "AC-1",
    title: "Edit the title",
    steps: [
      { action: "fill", selector: "input", value: "First note" },
      { action: "text", selector: "input", value: "First note" },
    ],
  }]));
  const output = execFileSync("npm", ["test"], { cwd: app, encoding: "utf8", timeout: 30000 });
  assert.match(output, /PASS AC-1 Edit the title/);
});
