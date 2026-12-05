import fs from "node:fs";
import path from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

// Workerd receives a single ES module, a per-app KV namespace and no host bindings.
export function openWorker(appDir: string, persist = true) {
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      host: "127.0.0.1",
      port: 0,
      compatibilityDate: "2026-01-01",
      modulesRoot: appDir,
      modules: [
        {
          type: "ESModule",
          path: path.join(appDir, "src/worker.js"),
          contents: fs.readFileSync(path.join(appDir, "src/worker.js"), "utf8"),
        },
      ],
      cf: false,
      kvNamespaces: ["DATA"],
      kvPersist: persist ? path.join(path.dirname(appDir), "worker-kv") : false,
      outboundService: () =>
        new Response("Outbound requests disabled", { status: 403 }),
    }),
  );
  return {
    async fetch(request: Request): Promise<Response> {
      const reply = await runtime.dispatchFetch(request.url, {
        method: request.method,
        headers: Object.fromEntries(request.headers),
        body: ["GET", "HEAD"].includes(request.method)
          ? undefined
          : new Uint8Array(await request.arrayBuffer()),
        redirect: "manual",
      });
      const headers = new Headers(Object.fromEntries(reply.headers));
      headers.delete("set-cookie");
      for (const cookie of reply.headers.getSetCookie())
        headers.append("set-cookie", cookie);
      return new Response(reply.body ? await reply.arrayBuffer() : null, {
        status: reply.status,
        headers,
      });
    },
    close: () => runtime.dispose(),
  };
}
