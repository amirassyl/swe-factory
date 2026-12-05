import fs from "node:fs";
import path from "node:path";

export const roles = [
  "PM",
  "Architect",
  "Designer",
  "Engineer",
  "QA",
  "Reviewer",
  "Release",
] as const;
export type Role = (typeof roles)[number];
export type FactoryEvent = {
  run: string;
  agent: string;
  role: Role | "Factory";
  ts: string;
  type: "task" | "msg" | "tool" | "gate" | "cost" | "ship";
  data: Record<string, unknown>;
};
export type Emit = (
  agent: string,
  role: FactoryEvent["role"],
  type: FactoryEvent["type"],
  data: FactoryEvent["data"],
) => void;

export function makeEmitter(
  dir: string,
  run: string,
  onEvent?: (event: FactoryEvent) => void,
): Emit {
  return (agent, role, type, data) => {
    const event = {
      run,
      agent,
      role,
      type,
      data,
      ts: new Date().toISOString(),
    };
    fs.appendFileSync(
      path.join(dir, "events.jsonl"),
      JSON.stringify(event) + "\n",
    );
    onEvent?.(event);
  };
}
