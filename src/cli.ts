import path from "node:path";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { runFactory } from "./engine.js";
import { decideReview, readReview } from "./spec-review.js";

async function promptReview(dir: string, revision: number, signal: AbortSignal) {
  const input = createInterface({ input: process.stdin, output: process.stderr });
  input.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
  try {
    while (!signal.aborted) {
      const answer = (await input.question(
        'Type "approve" or "revise" followed by your feedback: ',
        { signal },
      )).trim();
      if (/^approve$/i.test(answer)) {
        decideReview(dir, { revision, action: "approve" });
        return;
      }
      const feedback = /^revise\s+(.+)$/i.exec(answer)?.[1];
      if (feedback) {
        decideReview(dir, { revision, action: "revise", feedback });
        return;
      }
    }
  } finally {
    input.close();
  }
}

const { values } = parseArgs({
  options: {
    idea: { type: "string" },
    review: { type: "string" },
    revision: { type: "string" },
    approve: { type: "boolean" },
    revise: { type: "string" },
    deploy: { type: "boolean" },
    github: { type: "boolean" },
    "max-cost": { type: "string" },
    "max-minutes": { type: "string" },
  },
});
const runsDir = path.resolve(process.env.RUNS_DIR ?? "runs");
const reviewMode = [values.review, values.revision, values.approve, values.revise]
  .some((value) => value !== undefined);
if (reviewMode) {
  try {
    const revision = Number(values.revision);
    if (
      !values.review ||
      !/^[a-zA-Z0-9][\w-]{0,119}$/.test(values.review) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      values.idea !== undefined ||
      Boolean(values.approve) === (values.revise !== undefined)
    ) {
      throw Error('Usage: npm run factory -- --review RUN --revision N (--approve | --revise "what should change")');
    }
    const decision = values.approve
      ? { revision, action: "approve" as const }
      : { revision, action: "revise" as const, feedback: values.revise!.trim() };
    if (decision.action === "revise" && !decision.feedback)
      throw Error("Describe what should change in the spec.");
    decideReview(path.join(runsDir, values.review), decision);
    console.log(values.approve ? "Spec approved." : "Revision requested.");
  } catch (e) {
    console.error(String(e));
    process.exitCode = 1;
  }
} else if (!values.idea) {
  console.error(
    'Usage: npm run factory -- --idea "simple notes app" [--max-minutes N] [--deploy] [--github] (Claude also supports --max-cost USD)',
  );
  process.exitCode = 2;
} else {
  const run =
    new Date().toISOString().replace(/[:.]/g, "-") +
    "-" +
    randomUUID().slice(0, 8);
  const dir = path.join(runsDir, run);
  let prompt: AbortController | undefined;
  try {
    const result = await runFactory({
      idea: values.idea,
      run,
      dir,
      deploy: values.deploy,
      github: values.github,
      maxCost:
        values["max-cost"] !== undefined
          ? Number(values["max-cost"])
          : undefined,
      maxMinutes: values["max-minutes"]
        ? Number(values["max-minutes"])
        : undefined,
      onEvent: (event) => {
        console.log(JSON.stringify(event));
        if (prompt && readReview(dir)?.status !== "pending") {
          prompt.abort();
          prompt = undefined;
        }
        if (event.type === "gate" && event.data.name === "spec-review") {
          const { revision, request, behaviors, assumptions } = event.data;
          if (
            typeof revision !== "number" ||
            !Array.isArray(behaviors) ||
            !Array.isArray(assumptions)
          ) return;
          const command = `npm run factory -- --review ${run} --revision ${revision}`;
          const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
          console.error([
            `Spec review · revision ${revision}`,
            String(request),
            "Proposed behaviors",
            ...behaviors.map((behavior) => `- ${behavior}`),
            "Assumptions that affect the build",
            ...(assumptions.length ? assumptions.map((assumption) => `- ${assumption}`) : ["None"]),
            ...(interactive ? [] : [
              "Approve or request changes from another terminal",
              `${command} --approve`,
              `${command} --revise "what should change"`,
            ]),
          ].join("\n"));
          if (interactive) {
            prompt?.abort();
            prompt = new AbortController();
            const { signal } = prompt;
            void promptReview(dir, revision, signal).catch((error) => {
              if (!signal.aborted) console.error(String(error));
            });
          }
        }
      },
    });
    console.log("Shipped", result.url);
    console.log(
      result.cost === null
        ? "Usage counted toward the ChatGPT subscription."
        : "Reported API spend: $" + result.cost.toFixed(2),
    );
  } catch (e) {
    console.error(String(e));
    process.exitCode = 1;
  } finally {
    prompt?.abort();
  }
}
