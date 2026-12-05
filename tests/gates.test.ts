import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkApp } from "../src/gates.js";

test("text assertions read edited field values and ordinary page text", async (t) => {
  const app = await mkdtemp(path.join(os.tmpdir(), "factory-fields-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(path.join(app, "public"));
  await writeFile(
    path.join(app, "public/index.html"),
    '<input value="old"><textarea>old</textarea><p>Saved locally</p>',
  );
  const [result] = await checkApp(app, [{
    criterion: "AC-1",
    title: "Read the current draft",
    steps: [
      { action: "fill", selector: "input", value: "new" },
      { action: "fill", selector: "textarea", value: "first\nsecond" },
      { action: "text", selector: "input", value: "new" },
      { action: "text", selector: "textarea", value: "first\nsecond" },
      { action: "text", selector: "p", value: "locally" },
    ],
  }], AbortSignal.timeout(20000));
  assert.equal(result.passed, true, result.detail);
});
