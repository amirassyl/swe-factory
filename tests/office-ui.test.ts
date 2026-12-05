import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, expect } from "@playwright/test";
import { createDashboard } from "../src/server.js";

test(
  "office restores history, animates each live handoff once and retries the failed brief",
  { timeout: 30000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-office-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    function append(run: string, agent: string, type: string, data: object) {
      const dir = path.join(root, run);
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(
        path.join(dir, "events.jsonl"),
        JSON.stringify({
          run,
          agent,
          type,
          data,
          ts: new Date().toISOString(),
        }) + "\n",
      );
    }
    const started: string[] = [];
    // Codex is unavailable here, so Ask falls back to its quick local answers.
    const server = createDashboard(
      root,
      async ({ idea, run }) => {
        started.push(idea);
        append(run, "factory", "msg", { idea, text: idea });
      },
      undefined,
      undefined,
      async () => {
        throw Error("Codex unavailable in tests");
      },
    ).listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const run = "first";
    const idea = "Build a notebook";
    const transfer = {
      from: "pm",
      to: "architect",
      title: "Notebook spec",
      taskId: "spec",
      eventId: "first/1",
    };
    append(run, "factory", "msg", { idea, text: idea });
    append(run, "architect", "handoff", transfer);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    // Observe the boundary between event consumption and scene playback. The
    // server, persistence, dashboard, and EventSource are real in this test.
    await page.route("**/office.js", (route) =>
      route.fulfill({
        contentType: "application/javascript",
        body: `window.OfficeScene = {
      mount() {}, reset() {}, setWorkers() {}, bubble(...args) { window.bubbles.push(args); },
      handoff(...args) { window.deliveries.push(args); }
    }; window.deliveries = []; window.bubbles = [];`,
      }),
    );
    const deliveries = () =>
      page.evaluate(
        () => (window as unknown as { deliveries: string[][] }).deliveries,
      );
    await page.goto("http://127.0.0.1:" + address.port, {
      waitUntil: "domcontentloaded",
    });
    await expect(page.locator("#connection")).toHaveText("Live");
    assert.deepEqual(await deliveries(), []);
    await page.locator("#channel-open").click();
    await expect(page.locator("#messages")).toContainText(
      "Manager passed “Notebook spec” to Architect.",
    );
    await page.keyboard.press("Escape");
    await expect(page.locator("#channel-open")).toBeFocused();

    const done = {
      id: "spec",
      title: "Notebook spec",
      owner: "pm",
      status: "done",
    };
    append(run, "pm", "task", done);
    append(run, "pm", "task", done);
    await expect
      .poll(() =>
        page.evaluate(
          () => (window as unknown as { bubbles: string[][] }).bubbles,
        ),
      )
      .toEqual([["Manager", "Finished: Notebook spec"]]);
    const liveTransfer = {
      ...transfer,
      title: "Build editor",
      from: "architect",
      to: "eng-1",
      taskId: "edit",
      eventId: "first/2",
    };
    append(run, "eng-1", "handoff", liveTransfer);
    append(run, "eng-1", "handoff", liveTransfer);
    await expect
      .poll(deliveries)
      .toEqual([["Architect", "Engineer 1", "Build editor", false]]);
    await page.emulateMedia({ reducedMotion: "reduce" });
    append(run, "eng-2", "handoff", {
      ...liveTransfer,
      eventId: "first/4",
      to: "eng-2",
      title: "Build storage",
    });
    await expect(page.locator("#office-update")).toHaveText(
      "Architect passed “Build storage” to Engineer 2.",
    );
    assert.equal((await deliveries()).length, 1);
    server.closeAllConnections();
    await expect(page.locator("#connection")).toHaveText("Reconnecting…");
    append(run, "qa", "handoff", {
      ...transfer,
      eventId: "first/3",
      from: "eng-1",
      to: "qa",
      title: "Editor checks",
    });
    append(run, "factory", "msg", {
      text: "browserType.launch: Executable doesn't exist",
      status: "failed",
    });
    await expect(page.locator("#new-run")).toHaveText("Retry run");
    assert.equal((await deliveries()).length, 1);
    await page.locator("#channel-open").click();
    await expect(
      page.locator("#messages .entry").filter({ hasText: "Build editor" }),
    ).toHaveCount(1);
    await expect(page.locator("#messages")).toContainText(
      "Engineer 1 passed “Editor checks” to Inspector.",
    );
    await page.keyboard.press("Escape");
    await page.locator("#ask-open").click();
    await page.locator("#ask-input").fill("Why did it stop?");
    await page.locator("#ask-input").press("Enter");
    await expect(page.locator("#ask-history")).toContainText(
      "checks did not run, so their outcome is unknown",
    );
    await page.locator("#ask-input").fill("Did the tests pass?");
    await page.locator("#ask-input").press("Enter");
    await expect(page.locator("#ask-history .entry").last()).toContainText(
      "checks did not run",
    );
    await page.keyboard.press("Escape");
    await expect(page.locator("#ask-open")).toBeFocused();
    await page.locator("#new-run").click();
    await expect(page.locator("#new-run")).toHaveText("Starting");
    assert.deepEqual(started, [idea]);
    await expect(page.locator("#run-id")).not.toHaveText("first · Run failed");
  },
);
