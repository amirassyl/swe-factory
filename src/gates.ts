import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { z } from "zod";
import { chromiumSandbox, openAppPage } from "./app-page.js";
import { validFile } from "./workspace.js";

const stepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("unit"),
    module: z.string().refine((v) => validFile(v) && v.endsWith(".js")),
    export: z.string(),
    args: z.array(z.json()),
    expected: z.json(),
  }),
  z.object({ action: z.literal("click"), selector: z.string() }),
  z.object({
    action: z.literal("fill"),
    selector: z.string(),
    value: z.string(),
  }),
  z.object({
    action: z.literal("press"),
    selector: z.string(),
    key: z.string(),
  }),
  // General-purpose check: an async function body run in the page; its
  // return value must equal expected. Reads anything the page can (computed
  // styles, dialogs a setup script recorded, storage, the clock).
  z.object({
    action: z.literal("script"),
    code: z.string().min(1).max(4000),
    expected: z.json(),
  }),
  z.object({ action: z.literal("noStorageWrites") }),
  z.object({ action: z.literal("noNetwork") }),
  z.object({ action: z.literal("sameDocument") }),
  z.object({ action: z.literal("reload") }),
  z.object({ action: z.literal("visible"), selector: z.string() }),
  z.object({
    action: z.literal("text"),
    selector: z.string(),
    value: z.string(),
  }),
  z.object({
    action: z.literal("count"),
    selector: z.string(),
    value: z.number().int().nonnegative(),
  }),
]);
function isAssertion(step: z.infer<typeof stepSchema>) {
  return ["text", "visible", "count", "unit", "script", "sameDocument", "noNetwork", "noStorageWrites"].includes(step.action);
}
export const scenario = z
  .object({
    entry: z.enum(["served", "offlineFile"]).optional(),
    // Script run before the app's own code on every page load: fix the date,
    // stub window.confirm/alert/prompt, make storage throw, seed data.
    setup: z.string().min(1).max(4000).optional(),
    // Browser window size, for responsive layouts (e.g. 375 x 812 for a phone).
    viewport: z
      .object({
        width: z.number().int().min(200).max(3000),
        height: z.number().int().min(200).max(3000),
      })
      .optional(),
    criterion: z.string().min(1),
    title: z.string().min(1),
    outcome: z.string().trim().min(1).optional(),
    steps: z.array(stepSchema).min(1).max(30),
  })
  .refine((s) => s.steps.some(isAssertion), "Include an assertion");
export const suite = z.array(scenario).min(1).max(40);
export type Scenario = z.infer<typeof scenario>;
export type Finding = {
  id: string;
  title: string;
  passed: boolean;
  detail?: string;
  failedStep?: { number: number; action: Scenario["steps"][number] };
};
const outcomes = z
  .array(z.string().trim().min(1))
  .min(1)
  .refine(
    (items) => new Set(items).size === items.length,
    "List each observable outcome only once per criterion",
  );
const criterion = z.object({
  id: z.string().regex(/^AC-[1-9]\d*$/),
  title: z.string().trim().min(1),
  outcomes: outcomes.optional(),
});
// Runs created before outcome-level approval contain only id and title.
export const criteriaSchema = z
  .array(criterion)
  .min(1)
  .max(20)
  .refine(
    (items) => new Set(items.map((c) => c.id)).size === items.length,
    "Duplicate criterion",
  )
  .refine(
    (items) => items.reduce((n, c) => n + (c.outcomes?.length ?? 1), 0) <= 40,
    "The approved outcomes must fit within the 40-scenario suite limit",
  );
export const draftCriteriaSchema = criteriaSchema.refine(
  (items) => items.every((c) => c.outcomes !== undefined),
  "List the individually testable outcomes for each criterion",
);
export function approvalBehaviors(criteria: z.infer<typeof criteriaSchema>) {
  return criteria.flatMap((c) =>
    (c.outcomes ?? [c.title]).map(
      (outcome) =>
        c.id +
        " · " +
        (c.title === outcome ? outcome : c.title + " — " + outcome),
    ),
  );
}
export function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
export function parseHoldout(criteriaInput: unknown, testsInput: unknown) {
  const criteria = criteriaSchema.parse(criteriaInput);
  const tests = suite.parse(testsInput);
  const byId = new Map(criteria.map((c) => [c.id, c]));
  const covered = new Map<string, Set<string>>();
  const evidence = new Map<string, string>();
  for (const test of tests) {
    const criterion = byId.get(test.criterion);
    if (!criterion) throw Error("Unknown holdout criterion " + test.criterion);
    const outcomes = covered.get(criterion.id) ?? new Set<string>();
    covered.set(criterion.id, outcomes);
    if (!criterion.outcomes) continue;
    if (!test.outcome || !criterion.outcomes.includes(test.outcome))
      throw Error(
        "Name an approved outcome for " + criterion.id + " in " + test.title,
      );
    if (!isAssertion(test.steps[test.steps.length - 1]))
      throw Error(
        "End the holdout with an assertion of the outcome: " + test.title,
      );
    const key = JSON.stringify([criterion.id, test.outcome]);
    const trace = JSON.stringify([test.entry ?? "served", test.steps]);
    if (evidence.has(trace) && evidence.get(trace) !== key)
      throw Error(
        "Different outcomes need distinct executable evidence: " + test.title,
      );
    evidence.set(trace, key);
    outcomes.add(test.outcome);
  }
  for (const c of criteria) {
    const seen = covered.get(c.id);
    if (!seen) throw Error("Missing holdout for " + c.id);
    for (const outcome of c.outcomes ?? [])
      if (!seen.has(outcome))
        throw Error("Missing holdout for " + c.id + " · " + outcome);
  }
  return tests;
}
// Playwright's :text(), :text-is() and :text-matches() select only the innermost
// element holding the text, so "#panel:text-matches('start')" never matches a
// panel whose words sit in a child <p>. Test writers mean "this element contains
// the text", so a text pseudo-class attached to another selector is read as a
// hasText filter on that element.
const TEXT_PSEUDO =
  /^(.*[^\s>+~,(]):(text|text-is|text-matches)\((["'])((?:\\.|(?!\3).)*)\3(?:\s*,\s*(["'])([a-z]*)\5)?\)$/s;
function escapeRegExp(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
export function textFilter(selector: string) {
  const match = TEXT_PSEUDO.exec(selector.trim());
  if (!match) return undefined;
  const [, base, kind, , raw, , flags = ""] = match;
  // Unescape only the quote: in :text-matches a backslash belongs to the regex (\\S, \\d).
  const value =
    kind === "text-matches"
      ? raw.replace(/\\(["'])/g, "$1")
      : raw.replace(/\\(.)/g, "$1");
  const hasText =
    kind === "text-matches"
      ? new RegExp(value, flags)
      : kind === "text-is"
        ? new RegExp("^\\s*" + escapeRegExp(value) + "\\s*$")
        : new RegExp(escapeRegExp(value), "i");
  return { base, hasText };
}
// Models often write Playwright's getByRole option as an attribute:
// role=button[name='X'][exact=true]. Rewrite it to the real syntax, [name='X' s].
const EXACT_ROLE = /\[name=(["'])((?:\\.|(?!\1).)*)\1\s*([is])?\]\s*\[exact=(true|false)\]/g;
export function normalizeSelector(selector: string) {
  return selector.replace(EXACT_ROLE, (_, q, name, flag, exact) =>
    "[name=" + q + name + q + (exact === "true" ? " s" : flag ? " " + flag : "") + "]",
  );
}
function locate(page: import("@playwright/test").Page, raw: string) {
  const selector = normalizeSelector(raw);
  const filter = textFilter(selector);
  return filter
    ? page.locator(filter.base).filter({ hasText: filter.hasText })
    : page.locator(selector);
}
// Compile every selector against a blank page, so a suite with invalid syntax
// goes back to its author instead of failing as if the app were broken.
export async function selectorErrors(tests: Scenario[], signal: AbortSignal) {
  signal.throwIfAborted();
  const browser = await chromium.launch({ headless: true, chromiumSandbox });
  try {
    const page = await browser.newPage();
    await page.setContent("<p></p>");
    const errors: string[] = [];
    // Scripts must at least compile; a syntax error is the author's to fix.
    const compile = (title: string, label: string, code: string, wrap: boolean) => {
      try {
        new vm.Script(wrap ? "(async () => {\n" + code + "\n})" : code);
      } catch (error) {
        errors.push(
          title + ": " + label + " does not compile -> " +
            String(error instanceof Error ? error.message : error) +
            ' (in JSON, a JavaScript "\\n" escape must be written "\\\\n")',
        );
      }
    };
    for (const test of tests) {
      if (test.setup) compile(test.title, "setup", test.setup, false);
      for (const step of test.steps)
        if (step.action === "script") compile(test.title, "script", step.code, true);
    }
    for (const test of tests)
      for (const step of test.steps)
        if ("selector" in step && typeof step.selector === "string")
          try {
            await locate(page, step.selector).count();
          } catch (error) {
            const message = String(error instanceof Error ? error.message : error)
              .replace(/^locator\.count:\s*/, "")
              .split("\n")[0];
            errors.push(test.title + ": " + step.selector + " -> " + message);
          }
    return [...new Set(errors)];
  } finally {
    await browser.close().catch(() => {});
  }
}
export function validateHoldout(app: string, dir: string) {
  return parseHoldout(
    readJson(path.join(app, "criteria.json")),
    readJson(path.join(dir, "holdout.json")),
  );
}
export function featureTests(app: string) {
  const dir = path.join(app, "tests");
  const files = fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".json"));
  if (!files.length) throw Error("Missing feature tests");
  return files.flatMap((f) => suite.parse(readJson(path.join(dir, f))));
}
// Serve only generated public assets inside a fresh browser context. The test
// document never receives the holdout, filesystem handles or host credentials.
export async function checkApp(
  app: string,
  tests: Scenario[],
  signal: AbortSignal,
  screenshot?: string,
) {
  signal.throwIfAborted();
  const browser = await chromium.launch({
    headless: true,
    chromiumSandbox,
  });
  const close = () => {
    void browser.close().catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  const results: Finding[] = [];

  try {
    signal.throwIfAborted();
    for (const test of tests) {
      signal.throwIfAborted();
      let session: Awaited<ReturnType<typeof openAppPage>> | undefined;
      let failedStep: Finding["failedStep"];
      try {
        session = await openAppPage(
          browser,
          app,
          test.viewport ? { viewport: test.viewport } : {},
          test.entry,
          test.setup,
        );
        const { page } = session;
        for (const [index, s] of test.steps.entries()) {
          failedStep = { number: index + 1, action: s };
          if (s.action === "reload") {
            await page.reload({ waitUntil: "domcontentloaded" });
            continue;
          }
          if (s.action === "unit") {
            const result = await page.evaluate(
              async ({ module, name, args }) => {
                const imported = await import("/" + module);
                return imported[name](...JSON.parse(args));
              },
              {
                module: s.module,
                name: s.export,
                args: JSON.stringify(s.args),
              },
            );
            expect(result).toEqual(s.expected);
            continue;
          }
          if (s.action === "script") {
            // Evaluated as a string through the protocol, so the app's CSP
            // does not block it.
            const result = await page.evaluate(
              "(async () => {\n" + s.code + "\n})()",
            );
            expect(result).toEqual(s.expected);
            continue;
          }
          if (s.action === "noStorageWrites") {
            await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
            expect(session.storageWrites, "browser storage writes since startup").toEqual([]);
            continue;
          }
          if (s.action === "noNetwork") {
            // Let the browser deliver CSP violation and protocol events for the last action.
            await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
            expect(session.networkAttempts, "network attempts since startup").toEqual([]);
            continue;
          }
          if (s.action === "sameDocument") {
            expect(session.documentCount(), "main documents since entry").toBe(1);
            continue;
          }
          const locator = locate(page, s.selector);
          if (s.action === "click") await locator.click();
          if (s.action === "fill") await locator.fill(s.value);
          if (s.action === "press") await locator.press(s.key);
          if (s.action === "visible")
            await expect(locator).toBeVisible({ timeout: 3000 });
          if (s.action === "text") {
            const isField = await locator.evaluate((element) =>
              element.matches("input, textarea"),
            );
            if (isField)
              await expect(locator).toHaveValue(s.value, { timeout: 3000 });
            else
              await expect(locator).toContainText(s.value, { timeout: 3000 });
          }
          if (s.action === "count")
            await expect(locator).toHaveCount(s.value, { timeout: 3000 });
        }
        failedStep = undefined;
        if (screenshot)
          await page.screenshot({ path: screenshot, timeout: 5000 });
        results.push({ id: test.criterion, title: test.title, passed: true });
      } catch (error) {
        signal.throwIfAborted();
        results.push({
          id: test.criterion,
          title: test.title,
          passed: false,
          detail: String(error).slice(0, 4000),
          failedStep,
        });
      } finally {
        await session?.close();
      }
    }
  } finally {
    signal.removeEventListener("abort", close);
    await browser.close();
  }
  return results;
}
