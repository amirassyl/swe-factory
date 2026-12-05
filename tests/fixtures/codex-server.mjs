// A subprocess fixture exercising both directions of the app-server stdio protocol.
import readline from "node:readline";
import assert from "node:assert/strict";

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const threadId = "test-thread";
const turnId = "test-turn";
const calls = [
  ["read_file", { name: "holdout.json" }, false],
  ["write_file", { name: "public/notes.js", content: 42 }, false],
  [
    "write_file",
    { name: "public/notes.js", content: "export const notes = [];" },
    true,
  ],
];
let nextCall = 0;
function issueCall() {
  const [tool, args] = calls[nextCall];
  send({
    id: 1000 + nextCall,
    method: "item/tool/call",
    params: {
      threadId,
      turnId,
      callId: String(nextCall),
      namespace: null,
      tool,
      arguments: args,
    },
  });
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const reply = (result) => send({ id: request.id, result });
  switch (request.method) {
    case "initialize":
      reply({ userAgent: "factory-test" });
      break;
    case "initialized":
      break;
    case "account/read":
      reply({
        account: {
          type: "chatgpt",
          email: "test@example.invalid",
          planType: "plus",
        },
        requiresOpenaiAuth: true,
      });
      break;
    case "config/read":
      reply({ config: {} });
      break;
    case "thread/start":
      assert.equal(request.params.ephemeral, true);
      assert.deepEqual(request.params.environments, []);
      assert.equal(request.params.approvalPolicy, "never");
      assert.equal(request.params.sandbox, "read-only");
      assert(request.params.dynamicTools.some((t) => t.name === "write_file"));
      reply({
        thread: { id: threadId },
        modelProvider: "openai",
        approvalPolicy: "never",
        sandbox: { type: "readOnly", networkAccess: false },
      });
      break;
    case "mcpServerStatus/list":
      reply({ data: [], nextCursor: null });
      break;
    case "turn/start":
      reply({ turn: { id: turnId, status: "inProgress" } });
      if (request.params.outputSchema) {
        assert(request.params.outputSchema.properties.criteria);
        send({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              type: "agentMessage",
              phase: "final_answer",
              text: JSON.stringify({
                stories: ["As a writer, I can save notes."],
                criteria: [
                  { id: "AC-1", title: "A saved note survives reload." },
                ],
                blocked: "",
              }),
            },
          },
        });
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: turnId, status: "completed" } },
        });
      } else issueCall();
      break;
    case undefined:
      assert.equal(request.id, 1000 + nextCall);
      assert.equal(request.result?.success, calls[nextCall][2]);
      if (++nextCall < calls.length) issueCall();
      else
        send({
          method: "turn/completed",
          params: {
            threadId,
            turn: { id: turnId, status: "completed", error: null },
          },
        });
      break;
    default:
      throw Error("Unexpected request " + request.method);
  }
}
