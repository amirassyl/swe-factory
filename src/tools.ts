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

export type Assignment = {
  actor: Actor;
  task: Task;
  board: Board;
  app: string;
  cwd: string;
  dir: string;
  idea: string;
  budget?: number;
  signal: AbortSignal;
};
export function taskTools(a: Assignment) {
  const { task, board, actor, cwd, dir } = a;
  const made: Task[] = [];
  const verdict = { blocked: "", screenshot: false, readCode: false };
  const written = new Set<string>();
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
      ["SPEC.md", "DESIGN.md", "UI.md", "criteria.json"].includes(name));
  const canCreate = ["architecture", "review", "ux"].includes(task.kind);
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
      { name: z.string() },
      async ({ name }) => {
        if (!allowedRead(name)) throw Error("File outside assignment");
        const content = fs.readFileSync(path.join(cwd, name), "utf8");
        if (buildFile(name) && !name.startsWith("tests/"))
          verdict.readCode = true;
        return ok(content);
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
        },
        async ({ title, files }) => {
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
          const feature = task.kind === "architecture";
          const next = board.create({
            id: (feature ? "feature" : "bug") + "-" + (board.tasks.size + 1),
            title,
            role: "Engineer",
            kind: feature ? "feature" : "bug",
            deps: feature ? ["architecture", "design"] : [],
            files,
          });
          board.depend(feature ? board.require("qa") : task, next);
          made.push(next);
          return ok(next);
        },
      ),
    );
  if (task.kind === "ux")
    tools.push(
      tool(
        "view_app",
        "View the rendered application screenshot",
        {},
        async () => {
          const data = fs
            .readFileSync(path.join(dir, "screen.png"))
            .toString("base64");
          verdict.screenshot = true;
          return {
            content: [
              {
                type: "image" as const,
                mimeType: "image/png",
                data,
              },
            ],
          };
        },
      ),
    );
  return {
    verdict,
    tools,
    made,
    written,
    server: createSdkMcpServer({ name: "factory", tools }),
  };
}
