// A subprocess fixture exercising both directions of the app-server stdio protocol.
import readline from "node:readline";
import assert from "node:assert/strict";

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const threadId = "test-thread";
const turnId = "test-turn";
let round = 0;
let ux = false;
function uxTurn(input) {
  const action = (tool, args) => ({ tool, arguments: JSON.stringify(args) });
  const stage = round++;
  const viewport = stage < 3 ? "desktop" : "mobile";
  if ([1, 2, 4, 5].includes(stage)) {
    assert(
      input.some(
        (item) =>
          item.type === "image" &&
          item.url.startsWith("data:image/png;base64,"),
      ),
    );
  }
  if (stage === 0 || stage === 3)
    return { actions: [action("open_app", { viewport })], done: true };
  if (stage === 1 || stage === 4)
    return {
      actions: [
        action("app_action", { step: { action: "click", selector: "button" } }),
        action("channel_post", { text: "premature observation" }),
      ],
      done: true,
    };
  assert(JSON.stringify(input).includes("Submitted"));
  return {
    actions: [
      action("record_journey", {
        observation: "Clicked Send and observed Submitted.",
      }),
    ],
    done: stage === 5,
  };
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
      ux = request.params.baseInstructions.includes("You are the Designer");
      assert.equal(request.params.ephemeral, true);
      assert.deepEqual(request.params.environments, []);
      assert.equal(request.params.approvalPolicy, "never");
      assert.equal(request.params.sandbox, "read-only");
      assert.deepEqual(request.params.dynamicTools, []);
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
    case "turn/start": {
      reply({ turn: { id: turnId, status: "inProgress" } });
      let answer;
      if (ux) {
        answer = uxTurn(request.params.input);
      } else if (request.params.outputSchema.properties.criteria) {
        answer = {
          stories: ["As a writer, I can save notes."],
          criteria: [
            {
              id: "AC-1",
              title: "A saved note survives reload.",
              outcomes: ["After reloading, the saved note is visible."],
            },
          ],
          assumptions: ["Notes are private to this browser."],
          blocked: "",
        };
      } else if (++round === 1) {
        answer = {
          actions: [
            {
              tool: "read_file",
              arguments: JSON.stringify({ name: "holdout.json" }),
            },
            {
              tool: "write_file",
              arguments: JSON.stringify({
                name: "public/notes.js",
                content: 42,
              }),
            },
          ],
          done: true,
        };
      } else {
        const feedback = JSON.stringify(request.params.input);
        assert.match(feedback, /read_file failed/);
        assert.match(feedback, /write_file failed/);
        assert(!feedback.includes("private"));
        answer = {
          actions: [
            {
              tool: "write_file",
              arguments: JSON.stringify({
                name: "public/notes.js",
                content: "export const notes = [];",
              }),
            },
          ],
          done: true,
        };
      }
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "agentMessage",
            phase: "final_answer",
            text: JSON.stringify(answer),
          },
        },
      });
      send({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed" } },
      });
      break;
    }
    default:
      throw Error("Unexpected request " + request.method);
  }
}
