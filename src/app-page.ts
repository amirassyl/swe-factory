import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { Browser, BrowserContextOptions } from "@playwright/test";
import { openWorker } from "./worker.js";
import { validFile } from "./workspace.js";

const mime: Record<string, string> = {
  ".html": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".txt": "text/plain",
};

// Each journey gets independent browser storage and ephemeral Worker KV.
// Chromium's own sandbox isolates generated apps from the machine. Hosted
// containers often lack the kernel features it needs; there the container is
// the boundary, so FACTORY_CHROMIUM_SANDBOX=0 turns it off.
export const chromiumSandbox = process.env.FACTORY_CHROMIUM_SANDBOX !== "0";

export async function openAppPage(
  browser: Browser,
  app: string,
  options: BrowserContextOptions = {},
  entry: "served" | "offlineFile" = "served",
  setup?: string,
) {
  const context = await browser.newContext({
    ...options,
    ...(entry === "offlineFile" ? { offline: true } : {}),
    serviceWorkers: "block",
    acceptDownloads: false,
  });
  let worker: ReturnType<typeof openWorker> | undefined;
  async function close() {
    try {
      await context.close();
    } finally {
      await worker?.close();
    }
  }
  try {
    const storageWrites: string[] = [];
    if (entry === "served" && fs.existsSync(path.join(app, "src/worker.js")))
      worker = openWorker(app, false);
    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (entry === "offlineFile") {
        if (url.protocol !== "file:") return route.abort("internetdisconnected");
        const assets = fs.realpathSync(path.join(app, "public"));
        try {
          const name = fs.realpathSync(fileURLToPath(url));
          if (name.startsWith(assets + path.sep) && fs.statSync(name).isFile())
            return route.continue();
        } catch { /* Missing local asset. */ }
        return route.abort();
      }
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
          if (result.headers.has("set-cookie")) storageWrites.push("Worker Set-Cookie");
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
    await context.exposeBinding("__factoryStorageWrite", (_source, operation: string) => {
      storageWrites.push(operation);
    });
    await context.addInitScript(() => {
      // DOMStorage protocol events cover property assignments as well as setItem.
      // Observe the remaining common browser persistence APIs before page scripts run.
      const observed: Array<[object | undefined, string[]]> = [
        [globalThis.IDBFactory?.prototype, ["deleteDatabase"]],
        [globalThis.IDBDatabase?.prototype, ["createObjectStore", "deleteObjectStore"]],
        [globalThis.IDBObjectStore?.prototype, ["add", "put", "delete", "clear", "createIndex", "deleteIndex"]],
        [globalThis.IDBCursor?.prototype, ["update", "delete"]],
        [globalThis.Cache?.prototype, ["add", "addAll", "put", "delete"]],
        [globalThis.CookieStore?.prototype, ["set", "delete"]],
      ];
      for (const [prototype, methods] of observed) {
        if (!prototype) continue;
        for (const name of methods) {
          const descriptor = Object.getOwnPropertyDescriptor(prototype, name);
          if (typeof descriptor?.value !== "function") continue;
          Object.defineProperty(prototype, name, { ...descriptor, value(...args: unknown[]) {
            (window as any).__factoryStorageWrite(prototype.constructor.name + "." + name);
            return Reflect.apply(descriptor.value, this, args);
          } });
        }
      }
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (...args) {
        const request = open.apply(this, args);
        request.addEventListener("upgradeneeded", () => (window as any).__factoryStorageWrite("IndexedDB upgrade"));
        return request;
      };
      const cookie = Object.getOwnPropertyDescriptor(Document.prototype, "cookie");
      if (cookie?.set) Object.defineProperty(Document.prototype, "cookie", {
        ...cookie, set(value) {
          (window as any).__factoryStorageWrite("document.cookie");
          cookie.set!.call(this, value);
        },
      });
    });
    const networkAttempts: string[] = [];
    // CSP can reject a request before Chromium emits a network event.
    await context.exposeBinding("__factoryBlockedRequest", (_source, url: string) => {
      networkAttempts.push("CSP blocked " + url);
    });
    await context.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", (event) => {
        if (/^(https?|wss?):/.test(event.blockedURI))
          (window as any).__factoryBlockedRequest(event.blockedURI);
      });
    });
    // A scenario's setup runs before the app's scripts on every load.
    if (setup) await context.addInitScript({ content: setup });
    const page = await context.newPage();
    const protocol = await context.newCDPSession(page);
    for (const event of ["domStorageItemAdded", "domStorageItemUpdated", "domStorageItemRemoved", "domStorageItemsCleared"] as const) {
      protocol.on(`DOMStorage.${event}`, ({ storageId }) => {
        storageWrites.push((storageId.isLocalStorage ? "localStorage" : "sessionStorage") + "." + event);
      });
    }
    await protocol.send("DOMStorage.enable");
    // Ignore the navigation used by the harness to deliver the entry document.
    let awaitingEntry = true;
    protocol.on("Network.requestWillBeSent", ({ type, request }) => {
      if (awaitingEntry && type === "Document") {
        awaitingEntry = false;
        return;
      }
      if (/^https?:/.test(request.url)) networkAttempts.push(request.method + " " + request.url);
    });
    protocol.on("Network.webSocketCreated", ({ url }) => networkAttempts.push("WebSocket " + url));
    await protocol.send("Network.enable");
    if (entry === "offlineFile") {
      await protocol.send("Network.overrideNetworkState", {
        offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0,
      });
    }
    let documents = 0;
    protocol.on("Page.frameNavigated", ({ frame }) => {
      if (!frame.parentId) documents++;
    });
    await protocol.send("Page.enable");
    page.setDefaultTimeout(3000);
    const entryUrl = entry === "offlineFile"
      ? pathToFileURL(path.resolve(app, "public/index.html")).href
      : "http://factory.test/";
    const response = await page.goto(entryUrl, {
      waitUntil: "domcontentloaded",
    });
    if (!response?.ok())
      throw Error("App entry failed to load: " + (response ? "HTTP " + response.status() : "no response"));
    return { page, close, networkAttempts, storageWrites, documentCount: () => documents };
  } catch (error) {
    await close();
    throw error;
  }
}
