import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { taskTools, type Assignment } from "./tools.js";
import { approvalBehaviors, draftCriteriaSchema } from "./gates.js";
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
          z.strictObject({
            id: z.string(),
            title: z.string(),
            outcomes: z.array(z.string()),
          }),
        ),
        assumptions: z.array(z.string()),
        blocked: z.string(),
      });
      let finalAnswer: string | undefined;
      let calls = 0;
      const actionBatch = z.strictObject({
        actions: z.array(
          z.strictObject({ tool: z.string(), arguments: z.string() }),
        ),
        done: z.boolean(),
      });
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
          rpc.send({
            id: message.id,
            error: {
              code: -32601,
              message: "Factory roles return structured actions.",
            },
          });
          throw Error("Codex requested an unavailable host action.");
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
        baseInstructions:
          system +
          " The factory executes requested actions from your final JSON response. Respond directly using the supplied JSON schema. The host has no execution tools.",
        dynamicTools: [],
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
      type RoleInput =
        | { type: "text"; text: string; text_elements: [] }
        | { type: "image"; url: string };
      const textInput = (text: string): RoleInput => ({
        type: "text",
        text,
        text_elements: [],
      });
      const manifest = [...catalog.values()].map(({ tool, schema }) => ({
        name: tool.name,
        description: tool.description,
        arguments: z.toJSONSchema(schema),
      }));
      let input: RoleInput[] = [
        textInput(
          prompt +
            (specTurn
              ? "\nReturn user stories, numbered acceptance criteria, and product-changing assumptions as final JSON. The factory saves the artifacts. Leave blocked empty for supported requests."
              : "\nReturn actions to execute in order. Each arguments field is a JSON-encoded object. After reads, inspect the returned results before making further decisions. Set done only when your assignment is complete. Available actions: " +
                JSON.stringify(manifest)),
        ),
      ];
      const renderActions = [
        "open_app",
        "view_app",
        "app_action",
        "replay_fix",
        "retry_replay",
      ];
      for (let round = 1; ; round++) {
        if (round > (a.task.kind === "ux" ? 49 : 24))
          throw Error("Codex role exceeded its action-round limit.");
        complete = false;
        turnId = undefined;
        finalAnswer = undefined;
        const turn = await request("turn/start", {
          threadId,
          environments: [],
          outputSchema: z.toJSONSchema(specTurn ? specification : actionBatch),
          input,
        });
        if (!turn.turn?.id || (turnId && turn.turn.id !== turnId))
          throw Error("Invalid Codex turn");
        turnId = turn.turn.id;
        while (!complete) await handle(await rpc.read());
        if (specTurn) break;
        if (!finalAnswer) throw Error("Codex returned no structured actions.");
        const batch = actionBatch.parse(JSON.parse(finalAnswer));
        input = [];
        let needsFeedback = false;
        for (const action of batch.actions) {
          if (++calls > 48)
            throw Error("Codex role exceeded its 48 action allowance.");
          a.signal.throwIfAborted();
          const entry = catalog.get(action.tool);
          if (!entry) throw Error("Codex requested an unassigned action.");
          a.board.emit(a.actor.name, a.actor.role, "tool", {
            name: action.tool,
          });
          try {
            const args = entry.schema.parse(JSON.parse(action.arguments));
            const result = await entry.tool.handler(args, {});
            needsFeedback ||=
              Boolean(result.isError) ||
              [
                "read_file",
                ...renderActions,
                "read_ux_evidence",
                "list_files",
                "channel_read",
                "board_list",
                "board_claim",
              ].includes(action.tool);
            for (const item of result.content) {
              if (item.type === "text")
                input.push(textInput(action.tool + ": " + item.text));
              else if (item.type === "image")
                input.push({
                  type: "image",
                  url: "data:" + item.mimeType + ";base64," + item.data,
                });
            }
            // Review the actual render before choosing the next interaction
            // or recording a verdict, even if the model batched more actions.
            if (renderActions.includes(action.tool)) {
              input.push(
                textInput(
                  "Inspect this render. Submit any further actions in the next round.",
                ),
              );
              break;
            }
          } catch (error) {
            needsFeedback = true;
            const code = (error as NodeJS.ErrnoException).code;
            const detail = code
              ? "File operation failed (" + code + ")"
              : error instanceof Error
                ? error.message.slice(0, 400)
                : "Invalid action";
            input.push(textInput(action.tool + " failed: " + detail));
            if (a.task.kind === "ux") break;
          }
        }
        if (batch.done && !needsFeedback) break;
        input.push(
          textInput(
            "Continue your assignment using the action schema. Return done=true and an empty actions array when finished.",
          ),
        );
      }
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
        const criteria = draftCriteriaSchema.parse(document.criteria);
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
          ...approvalBehaviors(criteria).map((behavior) => "- " + behavior),
          "",
          "## Assumptions",
          "",
          ...(document.assumptions.length
            ? document.assumptions.map((s) => "- " + s)
            : ["None."]),
          "",
        ].join("\n");
        const write = catalog.get("write_file");
        if (!write) throw Error("Missing PM artifact writer");
        for (const [name, content] of [
          ["SPEC.md", markdown],
          ["criteria.json", JSON.stringify(criteria, null, 2) + "\n"],
          [
            "assumptions.json",
            JSON.stringify(document.assumptions, null, 2) + "\n",
          ],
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
