import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { taskTools, type Assignment } from "./tools.js";
import { criteriaSchema } from "./gates.js";
import { startRpc, turnFailure, type RpcMessage } from "./codex-rpc.js";

type Tools = ReturnType<typeof taskTools>["tools"];
export async function codexTurn(
  a: Assignment,
  tools: Tools,
  system: string,
  prompt: string,
) {
  const directory = await mkdtemp(path.join(os.tmpdir(), "swe-factory-role-"));
  try {
    a.signal.throwIfAborted();
    const rpc = startRpc(directory, a.signal);
    let tokens: number | undefined;
    let running = false;
    let complete = false;
    let authenticated = false;
    try {
      let threadId: string | undefined;
      let turnId: string | undefined;
      const specTurn = a.actor.role === "PM" && a.task.kind === "spec";
      const specification = z.strictObject({
        stories: z.array(z.string()),
        criteria: z.array(
          z.strictObject({ id: z.string(), title: z.string() }),
        ),
        blocked: z.string(),
      });
      let finalAnswer: string | undefined;
      let calls = 0;
      const seen = new Set<string>();
      const catalog = new Map(
        tools.map((t) => [
          t.name,
          { tool: t, schema: z.strictObject(t.inputSchema) },
        ]),
      );
      async function handle(message: RpcMessage) {
        const p = message.params ?? {};
        if (
          authenticated &&
          message.method === "account/updated" &&
          p.authMode !== "chatgpt" &&
          p.authMode !== "chatgptAuthTokens"
        )
          throw Error("Codex requires a ChatGPT login for factory runs.");
        if (message.id !== undefined && message.method) {
          if (
            message.method !== "item/tool/call" ||
            !running ||
            p.threadId !== threadId ||
            !p.turnId ||
            (turnId && p.turnId !== turnId) ||
            p.namespace != null
          ) {
            rpc.send({
              id: message.id,
              error: { code: -32601, message: "Unavailable in a factory role" },
            });
            throw Error("Codex requested an unavailable action.");
          }
          if (typeof p.callId !== "string" || seen.has(p.callId))
            throw Error("Invalid duplicate Codex tool call");
          turnId = p.turnId;
          seen.add(p.callId);
          if (++calls > 48)
            throw Error("Codex role exceeded its 48 tool-call allowance.");
          const entry = catalog.get(p.tool);
          if (!entry) throw Error("Codex requested an unassigned tool.");
          const input = entry.schema.safeParse(p.arguments);
          a.board.emit(a.actor.name, a.actor.role, "tool", {
            name: p.tool,
            ...(input.success ? {} : { detail: "Invalid arguments" }),
          });
          try {
            if (!input.success)
              throw Error(
                "Invalid tool arguments: " +
                  input.error.issues
                    .map((i) => i.path.join(".") + " " + i.code)
                    .join(", "),
              );
            a.signal.throwIfAborted();
            const output = await entry.tool.handler(input.data, {});
            const contentItems = output.content.map((item) => {
              if (item.type === "text")
                return { type: "inputText", text: item.text };
              if (item.type === "image")
                return {
                  type: "inputImage",
                  imageUrl: "data:" + item.mimeType + ";base64," + item.data,
                };
              throw Error("Unsupported role tool content");
            });
            rpc.send({
              id: message.id,
              result: { success: !output.isError, contentItems },
            });
          } catch (error) {
            // OS errors include absolute paths. The model only needs to know
            // whether an artifact exists; keep host directory names private.
            const code = (error as NodeJS.ErrnoException)?.code;
            const text = code
              ? "File operation failed (" + code + ")"
              : error instanceof Error
                ? error.message.slice(0, 500)
                : "Tool failed";
            rpc.send({
              id: message.id,
              result: {
                success: false,
                contentItems: [{ type: "inputText", text }],
              },
            });
          }
          return;
        }
        if (!running || p.threadId !== threadId) return;
        if (
          message.method === "item/started" &&
          [
            "commandExecution",
            "fileChange",
            "mcpToolCall",
            "collabAgentToolCall",
            "subAgentActivity",
            "webSearch",
            "imageView",
            "imageGeneration",
            "hookPrompt",
          ].includes(p.item?.type)
        )
          throw Error("Codex attempted a tool outside this assignment.");
        if (
          specTurn &&
          message.method === "item/completed" &&
          p.item?.type === "agentMessage" &&
          p.item.phase !== "commentary"
        ) {
          if (typeof p.item.text === "string") finalAnswer = p.item.text;
        }
        if (message.method === "thread/tokenUsage/updated") {
          const total = p.tokenUsage?.total?.totalTokens;
          if (Number.isSafeInteger(total) && total >= 0) tokens = total;
        }
        if (message.method === "turn/completed") {
          if (!p.turn?.id || (turnId && p.turn.id !== turnId))
            throw Error("Unexpected Codex turn completion");
          turnId = p.turn.id;
          if (p.turn.status !== "completed")
            throw turnFailure(p.turn.error?.message ?? "");
          complete = true;
        }
      }
      const request = (method: string, params: unknown) =>
        rpc.request(method, params, handle);
      await request("initialize", {
        clientInfo: {
          name: "swe-factory",
          title: "SWE Factory",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      rpc.send({ method: "initialized" });
      const auth = await request("account/read", { refreshToken: false });
      if (auth?.account?.type !== "chatgpt")
        throw Error(
          "Codex factory roles require ChatGPT authentication. Run codex login with a ChatGPT account.",
        );
      authenticated = true;
      const { config } = await request("config/read", {
        cwd: directory,
        includeLayers: false,
      });
      const servers = Object.fromEntries(
        Object.keys(config?.mcp_servers ?? {}).map((name) => [
          name,
          { enabled: false },
        ]),
      );
      const started = await request("thread/start", {
        cwd: directory,
        runtimeWorkspaceRoots: [],
        environments: [],
        selectedCapabilityRoots: [],
        ephemeral: true,
        modelProvider: "openai",
        ...(process.env.FACTORY_MODEL
          ? { model: process.env.FACTORY_MODEL }
          : {}),
        sandbox: "read-only",
        approvalPolicy: "never",
        config: { mcp_servers: servers },
        baseInstructions: system,
        dynamicTools: [...catalog.values()].map(({ tool, schema }) => ({
          type: "function",
          name: tool.name,
          description: tool.description,
          inputSchema: z.toJSONSchema(schema),
          deferLoading: false,
        })),
      });
      if (
        started?.modelProvider !== "openai" ||
        started?.approvalPolicy !== "never" ||
        started?.sandbox?.type !== "readOnly" ||
        started.sandbox.networkAccess !== false ||
        !started.thread?.id
      )
        throw Error("Codex did not establish the restricted factory role.");
      threadId = started.thread.id;
      const mcp = await request("mcpServerStatus/list", {
        threadId,
        limit: 100,
        detail: "toolsAndAuthOnly",
      });
      if (
        !Array.isArray(mcp?.data) ||
        mcp.nextCursor ||
        mcp.data.some(
          (s: { runtimeStatus?: string }) => s.runtimeStatus !== "disabled",
        )
      )
        throw Error("Codex role has access to an external MCP server.");
      running = true;
      const turn = await request("turn/start", {
        threadId,
        environments: [],
        ...(specTurn ? { outputSchema: z.toJSONSchema(specification) } : {}),
        input: [
          {
            type: "text",
            text: specTurn
              ? prompt +
                "\nReturn the user stories and numbered acceptance criteria as the final JSON response. The factory saves both artifacts. Leave blocked empty unless the request cannot be implemented."
              : prompt,
            text_elements: [],
          },
        ],
      });
      if (!turn.turn?.id || (turnId && turn.turn.id !== turnId))
        throw Error("Invalid Codex turn");
      turnId = turn.turn.id;
      while (!complete) await handle(await rpc.read());
      if (specTurn) {
        // The PM's final response is a deliverable even when it makes no tool calls.
        if (!finalAnswer)
          throw Error("Codex PM did not return a final specification.");
        let document;
        try {
          document = specification.parse(JSON.parse(finalAnswer));
        } catch {
          throw Error("Codex PM returned an invalid structured specification.");
        }
        if (document.blocked.trim())
          throw Error("PM blocked: " + document.blocked.slice(0, 600));
        const criteria = criteriaSchema.parse(document.criteria);
        const stories = document.stories
          .map((story) => story.trim())
          .filter(Boolean);
        if (!stories.length) throw Error("Codex PM returned no user stories.");
        const markdown = [
          "# Product specification",
          "",
          "## User stories",
          "",
          ...stories.map((s) => "- " + s),
          "",
          "## Acceptance criteria",
          "",
          ...criteria.map((c) => "- **" + c.id + "** " + c.title),
          "",
        ].join("\n");
        const write = catalog.get("write_file");
        if (!write) throw Error("Missing PM artifact writer");
        for (const [name, content] of [
          ["SPEC.md", markdown],
          ["criteria.json", JSON.stringify(criteria, null, 2) + "\n"],
        ]) {
          a.signal.throwIfAborted();
          await write.tool.handler(write.schema.parse({ name, content }), {});
        }
      }
    } finally {
      await rpc.close();
      if (running && (complete || tokens !== undefined))
        a.board.emit(a.actor.name, a.actor.role, "cost", {
          provider: "codex",
          usd: null,
          ...(tokens === undefined ? {} : { tokens }),
        });
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
