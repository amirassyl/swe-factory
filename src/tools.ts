import fs from "node:fs";
import path from "node:path";
import {
  createSdkMcpServer,
  tool,
  type SdkMcpToolDefinition,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { Actor, Board, Task } from "./board.js";
import { buildFile, validFile } from "./workspace.js";

import { UxReview, readUxEvidence } from "./ux-review.js";
import { parseHoldout, readJson, type Finding } from "./gates.js";
import { uxStep } from "./ux-browser.js";

function rendered({ png, tree }: { png: Buffer; tree: string }) {
  return {
    content: [
      { type: "text" as const, text: tree },
      {
        type: "image" as const,
        mimeType: "image/png",
        data: png.toString("base64"),
      },
    ],
  };
}

export type Assignment = {
  actor: Actor;
  task: Task;
  board: Board;
  app: string;
  cwd: string;
  dir: string;
  idea: string;
  gateResults?: Record<"tests" | "holdout", { passed: number; total: number }>;
  diagnosis?: { gate: string; failures: Array<Finding & { suite: "feature" | "holdout" }> };
  specRevision?: {
    previousSpec: string;
    behaviors: string[];
    assumptions: string[];
    feedback: string;
  };
  budget?: number;
  /** Why the previous attempt at this task was sent back. */
  rework?: string;
  signal: AbortSignal;
};
export function taskTools(a: Assignment) {
  const { task, board, actor, cwd, dir } = a;
  const made: Task[] = [];
  const verdict = { blocked: "" };
  // Fresh on each review, including when a repair invalidates a prior sign-off.
  const reviewPending = new Set<string>();
  if (task.kind === "review") {
    for (const name of ["SPEC.md", "criteria.json", "public/index.html"])
      reviewPending.add(name);
    const assets = path.join(cwd, "public");
    if (fs.existsSync(assets)) {
      const files = fs.readdirSync(assets, { recursive: true, encoding: "utf8" });
      for (const file of files) {
        const name = "public/" + file;
        if (buildFile(name) && fs.statSync(path.join(cwd, name)).isFile())
          reviewPending.add(name);
      }
    }
    if (fs.existsSync(path.join(cwd, "src/worker.js")))
      reviewPending.add("src/worker.js");
  }
  const uxReview =
    task.kind === "ux"
      ? new UxReview(
          a.app,
          dir,
          a.signal,
          task.deps.filter((id) => {
            const dep = board.require(id);
            return dep.status === "done" && Boolean(dep.uxEvidence);
          }),
        )
      : undefined;
  const written = new Set<string>();
  const inspected = new Set<string>();
  const repairOwners = new Set<string>();
  const ok = (value: unknown) => ({
    content: [
      {
        type: "text" as const,
        text: typeof value === "string" ? value : JSON.stringify(value),
      },
    ],
  });
  const allowedRead = (name: string) =>
    validFile(name) &&
    (buildFile(name) ||
      [
        "SPEC.md",
        "DESIGN.md",
        "UI.md",
        "criteria.json",
        "assumptions.json",
      ].includes(name));
  const canCreate = ["architecture", "review", "ux", "triage"].includes(task.kind);
  const tools: SdkMcpToolDefinition<any>[] = [
    tool("board_list", "List tasks and dependencies", {}, async () =>
      ok([...board.tasks.values()]),
    ),
    tool("board_claim", "Confirm current exclusive assignment", {}, async () =>
      ok(task),
    ),
    tool(
      "board_update",
      "Submit artifacts for verification; only the engine can mark done",
      {
        artifacts: z.array(z.string()).max(40),
        blocked: z.string().max(600).optional(),
      },
      async ({ artifacts, blocked }) => {
        if (blocked) verdict.blocked = blocked;
        if (artifacts.some((f) => !task.files.includes(f)))
          throw Error("Unknown artifact");
        task.artifacts = artifacts;
        return ok("Submitted for verification");
      },
    ),
    tool("channel_read", "Read team messages", {}, async () =>
      ok(board.messages.slice(-40)),
    ),
    tool(
      "channel_post",
      "Post a short handoff to the team",
      { text: z.string().min(1).max(800) },
      async ({ text }) => {
        board.post(actor, text);
        return ok("Posted");
      },
    ),
    tool("list_files", "List available project files", {}, async () =>
      ok(
        fs
          .readdirSync(cwd, { recursive: true, encoding: "utf8" })
          .filter((f) => allowedRead(f)),
      ),
    ),
    tool(
      "read_file",
      "Read a project file",
      {
        name: z.string(),
        ...(task.kind === "review"
          ? { related: z.array(z.string()).max(7).optional() }
          : {}),
      },
      async ({ name, related }) => {
        const names = [name, ...(related ?? [])];
        if (!names.every(allowedRead)) throw Error("File outside assignment");
        const contents = names.map((file) =>
          fs.readFileSync(path.join(cwd, file), "utf8"),
        );
        if (task.kind === "triage") inspected.add(name);
        for (const file of names) reviewPending.delete(file);
        if (names.length === 1) return ok(contents[0]);
        return ok(Object.fromEntries(names.map((file, i) => [file, contents[i]])));
      },
    ),
  ];
  if (task.files.length)
    tools.push(
      tool(
        "write_file",
        "Write only an assigned file",
        { name: z.string(), content: z.string().max(250000) },
        async ({ name, content }) => {
          if (!task.files.includes(name) || !validFile(name))
            throw Error("File outside assignment");
          if (name === "holdout.json")
            parseHoldout(readJson(path.join(a.app, "criteria.json")), JSON.parse(content));
          const file = path.join(name === "holdout.json" ? dir : cwd, name);
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, content);
          written.add(name);
          return ok("Saved");
        },
      ),
    );
  if (canCreate)
    tools.push(
      tool(
        "board_create",
        "Assign an engineering task or a concrete review bug",
        {
          title: z.string().min(3).max(800),
          files: z.array(z.string()).min(1).max(24),
          ...(task.kind === "architecture"
            ? { dependsOn: z.array(z.string()).max(5).optional() }
            : {}),
        },
        async ({ title, files, dependsOn = [] }) => {
          if (dependsOn.some((id: string) => !made.some((prior) => prior.kind === "feature" && prior.id === id)))
            throw Error("Feature dependencies must reference previously assigned features");

          if (
            files.some((f) => !buildFile(f)) ||
            new Set(files).size !== files.length
          )
            throw Error("Invalid generated app file set");
          if (
            task.kind === "architecture" &&
            (!files.some((f) => f.startsWith("tests/")) ||
              !files.some((f) => !f.startsWith("tests/")))
          )
            throw Error("Assign implementation and unique test suite files");
          if (
            task.kind === "architecture" &&
            (made.length >= 6 ||
              made.some((t) => t.files.some((f) => files.includes(f))))
          )
            throw Error("Feature assignments must be disjoint, maximum six");
          if (
            task.kind !== "architecture" &&
            files.some((f) => !fs.existsSync(path.join(a.app, f)))
          )
            throw Error("Review bugs must reference existing app files");
          let parent = task.kind === "architecture" ? board.require("qa") : task;
          let repairOwner: Task | undefined;
          if (task.kind === "triage") {
            if (!a.diagnosis) throw Error("Missing QA diagnosis");
            parent = board.require(a.diagnosis.gate);
            if (!parent.deps.includes(task.id))
              throw Error("Diagnosis does not belong to this gate");
            // A feature's own test suite can be repaired when the test itself is
            // wrong; the hidden acceptance scenarios never can.
            if (files.some((f) => !inspected.has(f)))
              throw Error("Assign only files you inspected");
            repairOwner = [...board.tasks.values()].find((owner) =>
              owner.kind === "feature" && owner.status === "done" &&
              files.every((f) => owner.files.includes(f)),
            );
            if (!repairOwner || repairOwners.has(repairOwner.id))
              throw Error("Create one scoped ticket per affected feature");
          }
          const feature = task.kind === "architecture";
          const id =
            (feature ? "feature" : "bug") + "-" + (board.tasks.size + 1);
          const next = board.create({
            id,
            ...(uxReview ? { uxEvidence: uxReview.attach(id) } : {}),
            title,
            role: "Engineer",
            kind: feature ? "feature" : "bug",
            deps: feature ? ["architecture", "design", ...new Set<string>(dependsOn)] : repairOwner ? [task.id] : [],
            files,
          }, actor);
          board.depend(parent, next);
          if (repairOwner) repairOwners.add(repairOwner.id);
          made.push(next);
          return ok(next);
        },
      ),
    );
  if (task.kind === "bug" && task.uxEvidence)
    tools.push(
      tool(
        "read_ux_evidence",
        "Inspect this ticket's original screenshot and reproduction steps",
        {},
        async () => rendered(readUxEvidence(dir, task.id)),
      ),
    );
  if (uxReview)
    tools.push(
      tool(
        "open_app",
        "Start a fresh desktop or mobile journey and inspect its screenshot and accessible controls.",
        { viewport: z.enum(["desktop", "mobile"]) },
        async ({ viewport }) => rendered(await uxReview.open(viewport)),
      ),
      tool(
        "view_app",
        "Refresh the screenshot and accessible controls for the current page without restarting the journey.",
        {},
        async () => rendered(await uxReview.snapshot()),
      ),
      tool(
        "app_action",
        "Interact with the current page and inspect its updated screenshot and controls. Use CSS or Playwright role/text selectors.",
        { step: uxStep },
        async ({ step }) => rendered(await uxReview.act(step)),
      ),
      tool(
        "record_journey",
        "Record the primary journey and its observed outcome on the active viewport.",
        { observation: z.string().trim().min(1).max(1200) },
        async ({ observation }) => {
          uxReview.observe(observation);
          return ok("Journey recorded");
        },
      ),
      tool(
        "replay_fix",
        "Start fresh at the original viewport and replay the actions for a repaired UX ticket. Inspect the result.",
        { bugId: z.string() },
        async ({ bugId }) => {
          const frame = await uxReview.replay(bugId);
          return rendered({
            ...frame,
            tree:
              board.require(bugId).title + "\nCurrent result:\n" + frame.tree,
          });
        },
      ),
      tool(
        "retry_replay",
        "If the saved selector failed after a fix, manually repeat the original journey from a fresh page on the same viewport. Explain the substitution when verifying.",
        { bugId: z.string() },
        async ({ bugId }) => rendered(await uxReview.retryReplay(bugId)),
      ),
      tool(
        "verify_fix",
        "Confirm the active replay shows the expected repaired behavior. Describe what you observed.",
        { bugId: z.string(), observation: z.string().trim().min(1).max(1200) },
        async ({ bugId, observation }) => {
          uxReview.verify(bugId, observation);
          return ok("Fix verified");
        },
      ),
    );
  return {
    uxReview,
    reviewPending,
    verdict,
    tools,
    made,
    written,
    server: createSdkMcpServer({ name: "factory", tools }),
  };
}
