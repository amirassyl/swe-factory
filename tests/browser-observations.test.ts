import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { checkApp, scenario } from "../src/gates.js";

async function runFixture(html: string, steps: unknown[], options = {}, worker?: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "factory-observations-"));
  try {
    await mkdir(path.join(dir, "public"));
    await writeFile(path.join(dir, "public/index.html"), html);
    if (worker) {
      await mkdir(path.join(dir, "src"));
      await writeFile(path.join(dir, "src/worker.js"), worker);
    }
    const journey = scenario.parse({ criterion: "AC-1", title: "Browser observation", steps, ...options });
    const [result] = await checkApp(dir, [journey], AbortSignal.timeout(20000));
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("sameDocument distinguishes an in-page update from a same-URL reload", async () => {
  const steps = [{ action: "click", selector: "button" }, { action: "sameDocument" }];
  const good = await runFixture('<button onclick="this.textContent=1">Add</button>', steps);
  assert.equal(good.passed, true, good.detail);
  const broken = await runFixture('<button onclick="location.reload()">Add</button>', steps);
  assert.equal(broken.failedStep?.action.action, "sameDocument");
  assert.match(broken.detail ?? "", /Received.*2/);
});

test("noNetwork records startup and click requests, including blocked fetches", async () => {
  const steps = [{ action: "click", selector: "button" }, { action: "noNetwork" }];
  const good = await runFixture("<button>Add</button>", steps);
  assert.equal(good.passed, true, good.detail);
  for (const html of [
    '<button>Add</button><script>fetch("/startup")</script>',
    '<button onclick="fetch(\'https://blocked.invalid/on-click\').catch(() => {})">Add</button>',
  ]) {
    const broken = await runFixture(html, steps);
    assert.equal(broken.failedStep?.action.action, "noNetwork", html + JSON.stringify(broken));
    assert.match(broken.detail ?? "", /startup|blocked\.invalid/);
  }
});

test("noStorageWrites distinguishes memory updates from transient browser writes", async () => {
  const steps = [{ action: "click", selector: "button" }, { action: "noStorageWrites" }];
  const good = await runFixture('<button onclick="this.textContent=1">Add</button>', steps);
  assert.equal(good.passed, true, good.detail);
  for (const [handler, storage] of [
    ["localStorage.setItem('count','1');localStorage.removeItem('count')", "localStorage"],
    ["sessionStorage.count=1;delete sessionStorage.count", "sessionStorage"],
    ["document.cookie='count=1';document.cookie='count=;max-age=0'", "document.cookie"],
  ]) {
    const broken = await runFixture(`<button onclick="${handler}">Add</button>`, steps);
    assert.equal(broken.failedStep?.action.action, "noStorageWrites", storage);
    assert.ok(broken.detail?.includes(storage));
  }
});

test("offlineFile runs the real counter from disk and exposes network dependencies", async () => {
  const html = '<output>0</output><button>Add</button>';
  const steps = [
    { action: "text", selector: "output", value: "0" },
    { action: "click", selector: "button" },
    { action: "click", selector: "button" },
    { action: "text", selector: "output", value: "2" },
    { action: "reload" },
    { action: "text", selector: "output", value: "0" },
  ];
  const good = await runFixture(html + `<script>
    if (location.protocol === "file:" && !navigator.onLine) {
      const output = document.querySelector("output");
      document.querySelector("button").onclick = () => output.value = Number(output.value) + 1;
    }
  </script>`, steps, { entry: "offlineFile" });
  assert.equal(good.passed, true, good.detail);
  const broken = await runFixture(html + '<script src="https://unavailable.invalid/counter.js"></script>',
    steps, { entry: "offlineFile" });
  assert.equal(broken.failedStep?.number, 4, broken.detail);
  assert.match(broken.detail ?? "", /Received.*0/);
});

test("noStorageWrites observes IndexedDB creation and Worker response cookies", async () => {
  const steps = [{ action: "visible", selector: "#ready" }, { action: "noStorageWrites" }];
  const db = await runFixture(`<p>Creating</p><script>
    const request = indexedDB.open("notes", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("notes");
    request.onsuccess = () => document.querySelector("p").id = "ready";
  </script>`, steps);
  assert.equal(db.failedStep?.action.action, "noStorageWrites", db.detail);
  assert.match(db.detail ?? "", /IndexedDB|createObjectStore/);
  const cookie = await runFixture(`<p>Waiting</p><script>
    fetch("/api/cookie").then(() => document.querySelector("p").id = "ready");
  </script>`, steps, {}, 'export default {fetch(){return new Response("ok",{headers:{"Set-Cookie":"count=1; Path=/"}})}}');
  assert.equal(cookie.failedStep?.action.action, "noStorageWrites", cookie.detail);
  assert.match(cookie.detail ?? "", /Set-Cookie/);
});
