import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  approvalBehaviors,
  checkApp,
  draftCriteriaSchema,
  normalizeSelector,
  parseHoldout,
  selectorErrors,
  textFilter,
} from "../src/gates.js";

test("text assertions read edited field values and ordinary page text", async (t) => {
  const app = await mkdtemp(path.join(os.tmpdir(), "factory-fields-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(path.join(app, "public"));
  await writeFile(
    path.join(app, "public/index.html"),
    '<input value="old"><textarea>old</textarea><p>Saved locally</p>',
  );
  const [result] = await checkApp(
    app,
    [
      {
        criterion: "AC-1",
        title: "Read the current draft",
        steps: [
          { action: "fill", selector: "input", value: "new" },
          { action: "fill", selector: "textarea", value: "first\nsecond" },
          { action: "text", selector: "input", value: "new" },
          { action: "text", selector: "textarea", value: "first\nsecond" },
          { action: "text", selector: "p", value: "locally" },
        ],
      },
    ],
    AbortSignal.timeout(20000),
  );
  assert.equal(result.passed, true, result.detail);
});

test("text pseudo-classes on a container match text held by its children", async (t) => {
  const app = await mkdtemp(path.join(os.tmpdir(), "factory-text-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(path.join(app, "public"));
  await writeFile(
    path.join(app, "public/index.html"),
    '<section id="empty-state"><h2>Your journal starts here</h2><p>Write your first entry.</p></section>',
  );
  const results = await checkApp(
    app,
    [
      ["#empty-state:text-matches('first|write|begin|start','i')", "visible"],
      ['#empty-state:text("first entry")', "visible"],
      ['#empty-state:text-matches("nothing here")', "absent"],
    ].map(([selector, expect], i) => ({
      criterion: "AC-" + (i + 1),
      title: selector,
      steps: [{ action: "count" as const, selector, value: expect === "visible" ? 1 : 0 }],
    })),
    AbortSignal.timeout(20000),
  );
  for (const r of results) assert.equal(r.passed, true, r.title + ": " + r.detail);
});

test("approved outcomes require distinct holdout evidence for confirmed and canceled deletion", () => {
  const cancel = "Cancel keeps both notes";
  const confirm = "Confirm removes only the selected note";
  const criteria = [
    { id: "AC-1", title: "Delete notes", outcomes: [cancel, confirm] },
  ];
  const scenario = (outcome: string, selector: string, remaining: number) => ({
    criterion: "AC-1",
    title: outcome,
    outcome,
    steps: [
      { action: "click", selector },
      { action: "count", selector: ".note", value: remaining },
    ],
  });
  const canceled = scenario(cancel, "#cancel", 2);
  const confirmed = scenario(confirm, "#confirm", 1);
  assert.deepEqual(approvalBehaviors(draftCriteriaSchema.parse(criteria)), [
    "AC-1 · Delete notes — " + cancel,
    "AC-1 · Delete notes — " + confirm,
  ]);
  assert.throws(
    () => parseHoldout(criteria, [canceled]),
    /Missing holdout.*Confirm/,
  );
  assert.throws(
    () =>
      parseHoldout(criteria, [
        canceled,
        { ...confirmed, steps: canceled.steps },
      ]),
    /distinct executable evidence/,
  );
  assert.throws(
    () =>
      parseHoldout(criteria, [canceled, { ...confirmed, outcome: "Deletes" }]),
    /approved outcome/,
  );
  assert.throws(
    () =>
      parseHoldout(criteria, [
        canceled,
        { ...confirmed, steps: [...confirmed.steps].reverse() },
      ]),
    /End the holdout/,
  );
  assert.deepEqual(parseHoldout(criteria, [canceled, confirmed]), [
    canceled,
    confirmed,
  ]);
  const legacy = [{ id: "AC-1", title: "Delete notes" }];
  assert.throws(
    () => draftCriteriaSchema.parse(legacy),
    /individually testable/,
  );
  const oldScenario = {
    criterion: "AC-1",
    title: cancel,
    steps: canceled.steps,
  };
  assert.deepEqual(parseHoldout(legacy, [oldScenario]), [oldScenario]);
});

test("a broken confirmation fails its own outcome while cancellation passes", async (t) => {
  const app = await mkdtemp(path.join(os.tmpdir(), "factory-delete-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(path.join(app, "public"));
  await writeFile(
    path.join(app, "public/index.html"),
    '<span class="note">same</span><span class="note">same</span><button id="cancel">Cancel</button><button id="confirm" onclick="document.querySelectorAll(\'.note\').forEach(n=>n.remove())">Confirm</button>',
  );
  const outcomes = ["Cancel keeps both notes", "Confirm removes only one note"];
  const scenarios = parseHoldout(
    [{ id: "AC-1", title: "Delete", outcomes }],
    [
      {
        criterion: "AC-1",
        title: "Cancel",
        outcome: outcomes[0],
        steps: [
          { action: "click", selector: "#cancel" },
          { action: "count", selector: ".note", value: 2 },
        ],
      },
      {
        criterion: "AC-1",
        title: "Confirm",
        outcome: outcomes[1],
        steps: [
          { action: "click", selector: "#confirm" },
          { action: "count", selector: ".note", value: 1 },
        ],
      },
    ],
  );
  const results = await checkApp(app, scenarios, AbortSignal.timeout(20000));
  assert.deepEqual(
    results.map((r) => [r.title, r.passed]),
    [
      ["Cancel", true],
      ["Confirm", false],
    ],
  );
});

test("an empty-state assertion cannot pass on a missing entry page", async (t) => {
  const app = await mkdtemp(path.join(os.tmpdir(), "factory-missing-entry-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(path.join(app, "public"));
  const [result] = await checkApp(app, [{
    criterion: "AC-1", title: "Starts empty",
    steps: [{ action: "count", selector: ".entry", value: 0 }],
  }], AbortSignal.timeout(20000));
  assert.equal(result.passed, false);
  assert.match(result.detail ?? "", /HTTP 404/);
});

test("a failed count preserves its step, selector and observed mismatch", async (t) => {
  const app = await mkdtemp(path.join(os.tmpdir(), "factory-diagnosis-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(path.join(app, "public"));
  await writeFile(path.join(app, "public/index.html"), "<button>Add</button>");
  const action = { action: "count" as const, selector: "button", value: 2 };
  const [result] = await checkApp(app, [{
    criterion: "AC-1", title: "Count controls",
    steps: [{ action: "visible", selector: "body" }, action],
  }], AbortSignal.timeout(20000));
  assert.equal(result.passed, false);
  assert.deepEqual(result.failedStep, { number: 2, action });
  assert.match(result.detail ?? "", /Expected[^\n]*2/);
  assert.match(result.detail ?? "", /Received[^\n]*1/);
});

test("role selectors written with [exact=true] become Playwright's exact-name syntax", () => {
  assert.equal(
    normalizeSelector("role=button[name='Delete note'][exact=true]"),
    "role=button[name='Delete note' s]",
  );
  assert.equal(
    normalizeSelector('#list >> role=button[name="Walk"][exact=false]'),
    '#list >> role=button[name="Walk"]',
  );
  assert.equal(normalizeSelector("#save-note:disabled"), "#save-note:disabled");
});

test("text-matches keeps regex escapes and invalid selectors are reported before checks run", async () => {
  assert.deepEqual(textFilter("#error:text-matches('\\S')")?.hasText, /\S/);
  const step = (selector: string) => ({ action: "visible" as const, selector });
  const errors = await selectorErrors(
    [
      { criterion: "AC-1", title: "ok", steps: [step("#a:has-text('x')"), step("role=button[name='Go' s]")] },
      { criterion: "AC-1", title: "bad", steps: [step("role=button[name='Go'][pressed=maybe]")] },
    ],
    new AbortController().signal,
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^bad: role=button/);
});

test("setup scripts and script checks cover dates, native dialogs, storage failure and styles", async (t) => {
  const app = await mkdtemp(path.join(os.tmpdir(), "factory-script-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(path.join(app, "public"));
  await writeFile(
    path.join(app, "public/index.html"),
    `<p id="day"></p><button id="del" style="color: rgb(200, 0, 0)">Delete</button><p id="msg"></p>
<script>
  document.getElementById("day").textContent = new Date().toISOString().slice(0, 10);
  document.getElementById("del").onclick = () => {
    if (!confirm("Delete this entry?")) return;
    try { localStorage.setItem("x", "1"); document.getElementById("msg").textContent = "Deleted"; }
    catch { document.getElementById("msg").textContent = "Could not save"; }
  };
</script>`,
  );
  const setup = `
    const fixed = new Date("2026-03-14T09:00:00Z").getTime();
    const RealDate = Date;
    Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [fixed])); } static now() { return fixed; } };
    window.__dialogs = [];
    window.confirm = (m) => { window.__dialogs.push(m); return true; };
    Storage.prototype.setItem = () => { throw new Error("quota"); };`;
  const results = await checkApp(
    app,
    [
      {
        criterion: "AC-1",
        title: "Fixed date, confirm, failed save and colour",
        setup,
        steps: [
          { action: "text", selector: "#day", value: "2026-03-14" },
          { action: "click", selector: "#del" },
          { action: "text", selector: "#msg", value: "Could not save" },
          { action: "script", code: "return window.__dialogs;", expected: ["Delete this entry?"] },
          {
            action: "script",
            code: "return getComputedStyle(document.querySelector('#del')).color;",
            expected: "rgb(200, 0, 0)",
          },
        ],
      },
    ],
    AbortSignal.timeout(20000),
  );
  assert.deepEqual(results.map((r) => [r.passed, r.detail]), [[true, undefined]]);
});

test("scripts that do not compile are reported and viewports size the page", async (t) => {
  const errors = await selectorErrors(
    [
      {
        criterion: "AC-1",
        title: "raw newline in a string",
        steps: [{ action: "script", code: "return 'a\nb';", expected: "a\nb" }],
      },
    ],
    new AbortController().signal,
  );
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^raw newline in a string: script does not compile/);

  const app = await mkdtemp(path.join(os.tmpdir(), "factory-viewport-"));
  t.after(() => rm(app, { recursive: true, force: true }));
  await mkdir(path.join(app, "public"));
  await writeFile(path.join(app, "public/index.html"), "<p>hi</p>");
  const [result] = await checkApp(
    app,
    [
      {
        criterion: "AC-1",
        title: "Phone width",
        viewport: { width: 375, height: 812 },
        steps: [{ action: "script", code: "return innerWidth;", expected: 375 }],
      },
    ],
    AbortSignal.timeout(20000),
  );
  assert.equal(result.passed, true, result.detail);
});
