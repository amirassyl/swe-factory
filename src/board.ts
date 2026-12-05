import fs from "node:fs";
import path from "node:path";
import type { Emit, Role } from "./events.js";

export type Status = "todo" | "claimed" | "review" | "done" | "blocked";
export type Task = {
  id: string;
  title: string;
  role: Role;
  files: string[];
  deps: string[];
  kind: string;
  status: Status;
  owner: string | null;
  artifacts: string[];
  uxEvidence?: string;
};
export type Draft = Pick<
  Task,
  "id" | "title" | "role" | "files" | "deps" | "kind" | "uxEvidence"
>;
export type Actor = { name: string; role: Role };
export class Board {
  tasks = new Map<string, Task>();
  messages: { agent: string; role: Role; text: string }[] = [];
  constructor(
    readonly dir: string,
    readonly emit: Emit,
  ) {}
  private save(task: Task) {
    const file = path.join(this.dir, "board.json");
    fs.writeFileSync(
      file + ".tmp",
      JSON.stringify([...this.tasks.values()], null, 2),
    );
    fs.renameSync(file + ".tmp", file);
    this.emit(task.owner ?? task.role, task.role, "task", { ...task });
  }
  create(draft: Draft) {
    if (
      this.tasks.size >= 64 ||
      this.tasks.has(draft.id) ||
      draft.deps.some((id) => !this.tasks.has(id))
    )
      throw Error("Invalid task, dependency, or task limit");
    const task: Task = { ...draft, status: "todo", owner: null, artifacts: [] };
    this.tasks.set(task.id, task);
    this.save(task);
    return task;
  }
  require(id: string) {
    const task = this.tasks.get(id);
    if (!task) throw Error("Unknown task " + id);
    return task;
  }
  claim(actor: Actor) {
    const locked = new Set(
      [...this.tasks.values()]
        .filter((t) => t.status === "claimed" || t.status === "review")
        .flatMap((t) => t.files),
    );
    const task = [...this.tasks.values()].find(
      (t) =>
        t.status === "todo" &&
        t.role === actor.role &&
        t.deps.every((id) => this.require(id).status === "done") &&
        t.files.every((f) => !locked.has(f)),
    );
    if (task) {
      task.status = "claimed";
      task.owner = actor.name;
      this.save(task);
    }
    return task;
  }
  status(task: Task, status: Status) {
    task.status = status;
    this.save(task);
  }
  depend(task: Task, dependency: Task) {
    if (task.status !== "todo" && task.status !== "claimed")
      throw Error("Task already finished");
    if (!task.deps.includes(dependency.id)) task.deps.push(dependency.id);
    this.save(task);
  }
  post(actor: Actor, text: string) {
    const message = { agent: actor.name, role: actor.role, text };
    this.messages.push(message);
    fs.appendFileSync(
      path.join(this.dir, "channel.jsonl"),
      JSON.stringify(message) + "\n",
    );
    this.emit(actor.name, actor.role, "msg", { text });
  }
}
