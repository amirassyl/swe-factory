import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { Duplex } from "node:stream";
import { createDashboard } from "../src/server.js";

test("dashboard serves recorded runs, resumes SSE, and restricts preview files and run launches", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-dashboard-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const assets = path.join(dir, "one/app/public");
  fs.mkdirSync(assets, { recursive: true });
  fs.writeFileSync(path.join(assets, "index.html"), "<h1>Notes</h1>");
  const log = path.join(dir, "one/events.jsonl");
  fs.writeFileSync(log, '{"n":1}\n{"n":2}\n{"partial"');
  fs.symlinkSync(log, path.join(assets, "leak"));
  let finish!: () => void;
  const done = new Promise<void>((resolve) => { finish = resolve; });
  t.after(() => finish());
  const launches: string[] = [];
  const app = createDashboard(
    dir,
    async ({ idea }) => {
      launches.push(idea);
      if (idea === "retry this brief") throw Error("Browser failed to launch");
      assert.equal(idea, "notes");
      await done;
    },
    undefined,
    async () => ({
      fetch: async (req: Request) =>
        Response.json({ path: new URL(req.url).pathname }),
      close: async () => {},
    }),
  );
  const server = http.createServer(app);
  // Exercise Node's HTTP parser and Express over an in-memory socket.
  function request(
    route: string,
    body?: object,
    extraHeaders: Record<string, string> = {},
  ) {
    return new Promise<{ status: number; output: string }>(
      (resolve, reject) => {
        let output = "";
        const socket = new Duplex({
          read() {},
          write(chunk, _, callback) {
            output += chunk.toString();
            callback();
            if (
              output.includes("\r\n\r\n") &&
              (!route.startsWith("/events") || output.includes("data:"))
            ) {
              setImmediate(() => {
                socket.destroy();
                resolve({ status: Number(output.split(" ")[1]), output });
              });
            }
          },
        });
        socket.on("error", reject);
        server.emit("connection", socket);
        const data = body ? JSON.stringify(body) : "";
        const headers = {
          Host: "127.0.0.1",
          Connection: "close",
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(data)),
          ...extraHeaders,
        };
        socket.push(
          [
            (body ? "POST " : "GET ") + route + " HTTP/1.1",
            ...Object.entries(headers).map(
              ([key, value]) => key + ": " + value,
            ),
            "",
            data,
          ].join("\r\n"),
        );
      },
    );
  }
  const replay = await request("/replay");
  assert.match(replay.output, /\[\{"n":1\},\{"n":2\}\]/);
  const stream = await request("/events", undefined, {
    "Last-Event-ID": "one/1",
  });
  assert.match(stream.output, /id: one\/2\ndata: \{"n":2\}/);
  assert.doesNotMatch(stream.output, /one\/1/);
  const initialCursor = await request("/events?after=one%2F1");
  assert.match(initialCursor.output, /id: one\/2/);
  assert.doesNotMatch(initialCursor.output, /id: one\/1/);
  const redirect = await request("/preview/one/");
  assert.equal(redirect.status, 307);
  const preview = redirect.output.match(
    /Location: http:\/\/(app-[0-9a-f]+\.localhost)\//i,
  )![1];
  const page = await request("/", undefined, { Host: preview });
  assert.match(page.output, /frame-ancestors/);
  assert.match(page.output, /<h1>Notes<\/h1>/);
  assert.equal(
    (await request("/leak", undefined, { Host: preview })).status,
    404,
  );
  const api = await request("/api/check", undefined, { Host: preview });
  assert.match(api.output, /"path":"\/api\/check"/);
  assert.equal(
    (await request("/run", { idea: "notes" }, { Host: preview })).status,
    405,
  );
  const start = (idea: unknown, origin = "http://127.0.0.1") =>
    request("/run", { idea }, { Origin: origin });
  assert.equal((await start("notes", "https://foreign.example")).status, 403);
  assert.equal((await start("  ")).status, 400);
  assert.equal((await start("  notes  ")).status, 202);
  assert.equal((await start("notes")).status, 409);
  finish();
  await new Promise((resolve) => setImmediate(resolve));
  const failed = await start("retry this brief");
  assert.equal(failed.status, 202);
  const initial = JSON.parse(failed.output.split("\r\n\r\n")[1]).runId;
  const failedReplay = await request("/replay");
  assert.match(failedReplay.output, /"idea":"retry this brief"/);
  assert.match(failedReplay.output, /"status":"failed","text":"Browser failed to launch"/);
  const retried = await start("retry this brief");
  assert.equal(retried.status, 202);
  const next = JSON.parse(retried.output.split("\r\n\r\n")[1]).runId;
  assert.notEqual(initial, next);
  assert.deepEqual(launches, ["notes", "retry this brief", "retry this brief"]);
});
