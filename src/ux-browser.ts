import { chromium, devices, type Browser } from "@playwright/test";
import { z } from "zod";
import { openAppPage, chromiumSandbox } from "./app-page.js";

const selector = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .describe('CSS or Playwright selector, e.g. role=button[name="Save"]');
export const uxStep = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("click"), selector }),
  z.strictObject({
    action: z.literal("fill"),
    selector,
    value: z.string().max(2000),
  }),
  z.strictObject({
    action: z.literal("press"),
    selector,
    key: z.string().min(1).max(80),
  }),
  z.strictObject({
    action: z.literal("scroll"),
    direction: z.enum(["up", "down"]),
    selector: selector
      .optional()
      .describe("Scrollable panel, or omit for the page"),
  }),
]);
export type UxStep = z.infer<typeof uxStep>;
export type UxViewport = "desktop" | "mobile";

export class UxBrowser {
  private browser?: Browser;
  private session?: Awaited<ReturnType<typeof openAppPage>>;
  private viewport?: UxViewport;

  constructor(
    private app: string,
    private signal: AbortSignal,
  ) {}

  private abort = () => {
    void this.close().catch(() => {});
  };

  async open(viewport: UxViewport) {
    this.signal.throwIfAborted();
    if (!this.browser) {
      this.browser = await chromium.launch({
        headless: true,
        chromiumSandbox,
      });
      this.signal.addEventListener("abort", this.abort, { once: true });
    }
    try {
      this.signal.throwIfAborted();
      await this.session?.close();
      this.session = undefined;
      const options =
        viewport === "desktop"
          ? { viewport: { width: 1440, height: 900 } }
          : { ...devices["Pixel 7"], deviceScaleFactor: 1 };
      this.session = await openAppPage(this.browser, this.app, options);
      this.viewport = viewport;
      return await this.snapshot();
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async snapshot() {
    this.signal.throwIfAborted();
    if (!this.session) throw Error("Open the app before inspecting it.");
    const { page } = this.session;
    if (new URL(page.url()).origin !== "http://factory.test")
      throw Error("The app left its local preview. Open a fresh journey.");
    const [png, tree] = await Promise.all([
      page.screenshot({ animations: "disabled", scale: "css", timeout: 5000 }),
      page.ariaSnapshot({ mode: "ai", timeout: 3000 }),
    ]);
    // AI snapshots mark keyboard focus with [active]. Remove session-local
    // references so the Designer chooses selectors that survive a repair.
    return { png, tree: tree.replace(/ \[ref=e\d+\]/g, "").slice(0, 24000) };
  }

  async act(step: UxStep) {
    this.signal.throwIfAborted();
    if (!this.session) throw Error("Open the app before interacting.");
    const { page } = this.session;
    if (step.action === "scroll") {
      const distance = step.direction === "down" ? 1 : -1;
      if (step.selector) {
        await page.locator(step.selector).evaluate(
          (panel, direction) =>
            panel.scrollBy({
              top: panel.clientHeight * direction * 0.8,
              behavior: "instant",
            }),
          distance,
        );
      } else {
        await page.evaluate(
          (direction) =>
            window.scrollBy({
              top: innerHeight * direction * 0.8,
              behavior: "instant",
            }),
          distance,
        );
      }
    } else {
      const control = page.locator(step.selector);
      if (step.action === "click") {
        if (this.viewport === "mobile") await control.tap();
        else await control.click();
      }
      if (step.action === "fill") await control.fill(step.value);
      if (step.action === "press") await control.press(step.key);
    }
    return this.snapshot();
  }

  async close() {
    this.signal.removeEventListener("abort", this.abort);
    const session = this.session;
    const browser = this.browser;
    this.session = undefined;
    this.browser = undefined;
    try {
      await session?.close();
    } finally {
      await browser?.close();
    }
  }
}
