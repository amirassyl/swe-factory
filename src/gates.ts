import fs from "node:fs";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { z } from "zod";
import { openWorker } from "./worker.js";
import { validFile } from "./workspace.js";

const step = z.discriminatedUnion("action", [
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
export const scenario = z
  .object({
    criterion: z.string().min(1),
    title: z.string().min(1),
    steps: z.array(step).min(1).max(30),
  })
  .refine(
    (s) =>
      s.steps.some((a) =>
        ["text", "visible", "count", "unit"].includes(a.action),
      ),
    "Include an assertion",
  );
export const suite = z.array(scenario).min(1).max(40);
export type Scenario = z.infer<typeof scenario>;
export type Finding = {
  id: string;
  title: string;
  passed: boolean;
  detail?: string;
};
export const criteriaSchema = z
  .array(
    z.object({
      id: z.string().regex(/^AC-[1-9]\d*$/),
      title: z.string().min(1),
    }),
  )
  .min(1)
  .max(20)
  .refine(
    (a) => new Set(a.map((c) => c.id)).size === a.length,
    "Duplicate criterion",
  );
export function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}
export function validateHoldout(app: string, dir: string) {
  const criteria = criteriaSchema.parse(
    readJson(path.join(app, "criteria.json")),
  );
  const tests = suite.parse(readJson(path.join(dir, "holdout.json")));
  if (
    criteria.some((c) => !tests.some((t) => t.criterion === c.id)) ||
    tests.some((t) => !criteria.some((c) => c.id === t.criterion))
  )
    throw Error("Holdout must cover each numbered criterion");
  return tests;
}
export function featureTests(app: string) {
  const dir = path.join(app, "tests");
  const files = fs
    .readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".json"));
  if (!files.length) throw Error("Missing feature tests");
  return files.flatMap((f) => suite.parse(readJson(path.join(dir, f))));
}
const mime: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain",
};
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
    chromiumSandbox: true,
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
      const context = await browser.newContext({
        serviceWorkers: "block",
        acceptDownloads: false,
      });
      const worker = fs.existsSync(path.join(app, "src/worker.js"))
        ? openWorker(app, false)
        : undefined;
      try {
        await context.routeWebSocket("**/*", (socket) => socket.close());
        await context.route("**/*", async (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== "http://factory.test") return route.abort();
          if (url.pathname.startsWith("/api/") && worker) {
            try {
              const request = route.request();
              const result = await worker.fetch(
                new Request(url, {
                  method: request.method(),
                  headers: request.headers(),
                  body: request.postDataBuffer()?.toString(),
                }),
              );
              const redirect = result.headers.get("location");
              if (redirect && new URL(redirect, url).origin !== url.origin)
                return route.abort();
              return await route.fulfill({
                status: result.status,
                headers: Object.fromEntries(result.headers),
                body: Buffer.from(await result.arrayBuffer()),
              });
            } catch {
              return route.fulfill({
                status: 502,
                body: "Worker request failed",
              });
            }
          }
          let name: string;
          try {
            name = decodeURIComponent(url.pathname.slice(1)) || "index.html";
          } catch {
            return route.abort();
          }
          if (!validFile(name)) return route.abort();
          const file = path.join(app, "public", name);
          if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile())
            return route.fulfill({ status: 404, body: "Missing asset" });
          await route.fulfill({
            path: file,
            contentType: mime[path.extname(name)] ?? "application/octet-stream",
            headers: {
              "Content-Security-Policy":
                "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'none'; worker-src 'none'; object-src 'none'; form-action 'none'",
            },
          });
        });
        const page = await context.newPage();
        page.setDefaultTimeout(3000);
        await page.goto("http://factory.test/", {
          waitUntil: "domcontentloaded",
        });
        for (const s of test.steps) {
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
          const locator = page.locator(s.selector);
          if (s.action === "click") await locator.click();
          if (s.action === "fill") await locator.fill(s.value);
          if (s.action === "press") await locator.press(s.key);
          if (s.action === "visible")
            await expect(locator).toBeVisible({ timeout: 3000 });
          if (s.action === "text")
            await expect(locator).toContainText(s.value, { timeout: 3000 });
          if (s.action === "count")
            await expect(locator).toHaveCount(s.value, { timeout: 3000 });
        }
        if (screenshot)
          await page.screenshot({ path: screenshot, timeout: 5000 });
        results.push({ id: test.criterion, title: test.title, passed: true });
      } catch (error) {
        signal.throwIfAborted();
        results.push({
          id: test.criterion,
          title: test.title,
          passed: false,
          detail: String(error).split("\n")[0].slice(0, 200),
        });
      } finally {
        try {
          await context.close();
        } finally {
          await worker?.close();
        }
      }
    }
  } finally {
    signal.removeEventListener("abort", close);
    await browser.close();
  }
  return results;
}
