import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Board } from "../src/board.js";
import { taskTools, type Assignment } from "../src/tools.js";

type Session = ReturnType<typeof taskTools>;
async function invoke(
  session: Session,
  name: string,
  args: Record<string, unknown>,
) {
  const tool = session.tools.find((tool) => tool.name === name);
  assert.ok(tool, "Missing Designer tool " + name);
  const result = await tool.handler(args, {});
  assert.ok(!result.isError, JSON.stringify(result.content));
  return result.content;
}

async function writeApp(app: string, repaired: boolean) {
  const update = repaired
    ? '"Saved " + document.querySelector("input").value'
    : '"Save failed"';
  await fs.writeFile(
    path.join(app, "public/index.html"),
    `
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <main><h1>Notes</h1><label>Title <input></label><button>Save</button>
    <p role="status">Ready</p></main>
    <script>document.querySelector("button").onclick = () => {
      document.querySelector("[role=status]").textContent = ${update};
    };</script>`,
  );
}

async function walk(
  session: Session,
  viewport: "mobile" | "desktop",
  expected: string,
) {
  const first = await invoke(session, "open_app", { viewport });
  const image = first.find((block) => block.type === "image");
  assert.ok(image && image.type === "image");
  const png = Buffer.from(image.data, "base64");
  assert.equal(png.toString("ascii", 1, 4), "PNG");
  const width = png.readUInt32BE(16);
  const height = png.readUInt32BE(20);
  assert.equal(width < height, viewport === "mobile");
  await invoke(session, "app_action", {
    step: { action: "fill", selector: "input", value: "Meeting" },
  });
  const result = await invoke(session, "app_action", {
    step: { action: "click", selector: "button" },
  });
  assert.ok(
    result.some(
      (block) => block.type === "text" && block.text.includes(expected),
    ),
  );
  assert.ok(result.some((block) => block.type === "image"));
  await invoke(session, "record_journey", {
    observation:
      "Entered Meeting and clicked Save. The visible result was " + expected,
  });
}

test("Designer reviews both viewports and replays an actual repair before sign-off", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "factory-ux-"));
  const app = path.join(dir, "app");
  await fs.mkdir(path.join(app, "public"), { recursive: true });
  const controller = new AbortController();
  const sessions: Session[] = [];
  t.after(async () => {
    for (const session of sessions) await session.uxReview?.close();
    controller.abort();
    await fs.rm(dir, { recursive: true, force: true });
  });
  const board = new Board(dir, () => {});
  const task = board.create({
    id: "ux",
    kind: "ux",
    title: "Review the notes interface",
    role: "Designer",
    deps: [],
    files: [],
  });
  const assignment: Assignment = {
    actor: { name: "designer", role: "Designer" },
    app,
    cwd: app,
    dir,
    task,
    board,
    idea: "Notes",
    signal: controller.signal,
  };
  function assignmentSession() {
    const session = taskTools(assignment);
    sessions.push(session);
    return session;
  }
  await writeApp(app, false);
  const review = assignmentSession();
  assert.ok(review.uxReview);
  await invoke(review, "open_app", { viewport: "desktop" });
  await assert.rejects(() =>
    invoke(review, "record_journey", {
      observation: "Only looked at the initial page",
    }),
  );
  await walk(review, "desktop", "Save failed");
  assert.match(review.uxReview.needs().join(" "), /mobile/i);
  await walk(review, "mobile", "Save failed");
  await invoke(review, "board_create", {
    title: "Saving a named note returns Save failed",
    files: ["public/index.html"],
  });
  const [bug] = review.made;
  assert.ok(bug);
  assert.ok(task.deps.includes(bug.id));
  const engineer = taskTools({
    ...assignment,
    task: bug,
    actor: { name: "eng-1", role: "Engineer" },
  });
  const evidence = await invoke(engineer, "read_ux_evidence", {});
  assert.ok(evidence.some((block) => block.type === "image"));
  assert.ok(
    evidence.some(
      (block) => block.type === "text" && block.text.includes("Meeting"),
    ),
  );
  assert.ok(!engineer.tools.some((tool) => tool.name === "verify_fix"));
  await review.uxReview.close();

  board.status(bug, "done");
  const stillBroken = assignmentSession();
  assert.ok(stillBroken.uxReview);
  const failedReplay = await invoke(stillBroken, "replay_fix", {
    bugId: bug.id,
  });
  assert.ok(
    failedReplay.some(
      (block) => block.type === "text" && block.text.includes("Save failed"),
    ),
  );
  assert.match(stillBroken.uxReview.needs().join(" "), new RegExp(bug.id));
  await invoke(stillBroken, "board_create", {
    title: "Repair still shows Save failed after entering Meeting",
    files: ["public/index.html"],
  });
  const [followup] = stillBroken.made;
  assert.ok(followup && task.deps.includes(followup.id));
  await stillBroken.uxReview.close();
  board.status(followup, "done");

  await writeApp(app, true);
  const repair = assignmentSession();
  assert.ok(repair.uxReview);
  await walk(repair, "desktop", "Saved Meeting");
  await walk(repair, "mobile", "Saved Meeting");
  assert.match(repair.uxReview.needs().join(" "), new RegExp(followup.id));
  await assert.rejects(() =>
    invoke(repair, "verify_fix", {
      bugId: followup.id,
      observation: "I assume the change works",
    }),
  );
  const result = await invoke(repair, "replay_fix", { bugId: followup.id });
  assert.ok(
    result.some(
      (block) => block.type === "text" && block.text.includes("Saved Meeting"),
    ),
  );
  assert.ok(result.some((block) => block.type === "image"));
  await assert.rejects(() =>
    invoke(repair, "retry_replay", { bugId: followup.id }),
  );
  assert.notDeepEqual(repair.uxReview.needs(), []);
  await invoke(repair, "verify_fix", {
    bugId: followup.id,
    observation:
      "The replay showed Saved Meeting after clicking Save on mobile.",
  });
  assert.deepEqual(repair.uxReview.needs(), []);
  await repair.uxReview.close();

  // A subsequent change preserves Save but replaces its underlying HTML tag.
  const index = path.join(app, "public/index.html");
  const html = (await fs.readFile(index, "utf8"))
    .replace("<button>Save</button>", '<a href="#" role="button">Save</a>')
    .replace('querySelector("button")', 'querySelector("a")');
  await fs.writeFile(index, html);
  const redesigned = assignmentSession();
  const divergence = await invoke(redesigned, "replay_fix", {
    bugId: followup.id,
  });
  assert.ok(
    divergence.some(
      (block) => block.type === "text" && /failed|stopped/i.test(block.text),
    ),
  );
  const verified = {
    bugId: followup.id,
    observation: "The renamed Save control persisted Meeting.",
  };
  await assert.rejects(() => invoke(redesigned, "verify_fix", verified));
  await invoke(redesigned, "retry_replay", { bugId: followup.id });
  await assert.rejects(() => invoke(redesigned, "verify_fix", verified));
  await invoke(redesigned, "app_action", {
    step: { action: "fill", selector: "input", value: "Meeting" },
  });
  const alternate = await invoke(redesigned, "app_action", {
    step: { action: "click", selector: 'role=button[name="Save"]' },
  });
  assert.ok(
    alternate.some(
      (block) => block.type === "text" && block.text.includes("Saved Meeting"),
    ),
  );
  await invoke(redesigned, "verify_fix", verified);
  assert.doesNotMatch(
    redesigned.uxReview!.needs().join(" "),
    new RegExp(followup.id),
  );
});
