import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createDashboard } from "../src/server.js";
import { readReview, reviewSpec, type SpecDraft } from "../src/spec-review.js";

test("a user can revise a live spec, refresh, and approve its replacement", { timeout: 15000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-review-ui-"));
  const dir = path.join(root, "notes");
  fs.mkdirSync(dir);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const server = createDashboard(root, async () => {}).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const controller = new AbortController();
  t.after(() => controller.abort());

  function event(type: string, data: object) {
    fs.appendFileSync(path.join(dir, "events.jsonl"),
      JSON.stringify({ run: "notes", ts: new Date().toISOString(), type, agent: "pm", data }) + "\n");
  }
  function present(draft: SpecDraft) {
    const decision = reviewSpec(dir, draft, controller.signal);
    decision.catch(() => {}); // Clean up the waiting gate if a browser assertion fails.
    event("gate", { name: "spec-review", ...draft });
    return decision;
  }

  const draft = {
    request: "Save a note",
    revision: 1,
    behaviors: ["A saved note reopens with its body."],
    assumptions: ["Titles are required."],
  };
  event("msg", { idea: draft.request, text: draft.request });
  const first = present(draft);
  await page.goto("http://127.0.0.1:" + address.port, { waitUntil: "domcontentloaded" });
  await expect(page.locator("#idea")).toHaveText(draft.request);
  await expect(page.getByText(draft.behaviors[0])).toBeVisible();
  await expect(page.getByText(draft.assumptions[0])).toBeVisible();
  // Until the spec is approved, the project shows only its spec.
  await expect(page.locator("#build-step")).toBeHidden();
  await page.getByRole("button", { name: "Revise", exact: true }).click();
  const feedback = page.getByLabel("What should change?");
  await feedback.fill("  ");
  await page.getByRole("button", { name: "Request revision" }).click();
  await expect(feedback).toBeFocused();
  assert.equal(readReview(dir)?.status, "pending");
  await feedback.fill("Allow untitled notes.");
  await page.getByRole("button", { name: "Request revision" }).click();
  assert.deepEqual(await first, { revision: 1, action: "revise", feedback: "Allow untitled notes." });

  const second = present({ ...draft, revision: 2, behaviors: ["A note can be saved without a title."], assumptions: [] });
  await expect(page.getByText("Draft 2")).toBeVisible();
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.getByText("A note can be saved without a title.")).toBeVisible();
  await expect(page.getByText("None flagged.")).toBeVisible();
  await page.getByLabel("Viewing").selectOption("replay");
  await expect(page.getByRole("button", { name: "Approve spec" })).toBeHidden();
  await page.getByLabel("Viewing").selectOption("live");
  await page.getByRole("button", { name: "Approve spec" }).click();
  assert.deepEqual(await second, { revision: 2, action: "approve" });
  await expect(page.getByText("The team is building from this spec.")).toBeVisible();
  await expect(page.locator("#build-step")).toBeVisible();
});
