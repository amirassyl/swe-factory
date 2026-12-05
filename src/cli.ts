import path from "node:path";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { runFactory } from "./engine.js";
const { values } = parseArgs({
  options: {
    idea: { type: "string" },
    deploy: { type: "boolean" },
    github: { type: "boolean" },
    "max-cost": { type: "string" },
    "max-minutes": { type: "string" },
  },
});
if (!values.idea) {
  console.error(
    'Usage: npm run factory -- --idea "simple notes app" [--max-minutes N] [--deploy] [--github] (Claude also supports --max-cost USD)',
  );
  process.exitCode = 2;
} else {
  const run =
    new Date().toISOString().replace(/[:.]/g, "-") +
    "-" +
    randomUUID().slice(0, 8);
  try {
    const result = await runFactory({
      idea: values.idea,
      run,
      dir: path.resolve(process.env.RUNS_DIR ?? "runs", run),
      deploy: values.deploy,
      github: values.github,
      maxCost:
        values["max-cost"] !== undefined
          ? Number(values["max-cost"])
          : undefined,
      maxMinutes: values["max-minutes"]
        ? Number(values["max-minutes"])
        : undefined,
      onEvent: (event) => console.log(JSON.stringify(event)),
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
  }
}
