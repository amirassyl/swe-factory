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
  private readonly assignedBy = new Map<string, Actor>();
  private readonly completions = new Map<string, number>();
  private readonly deliveries = new Set<string>();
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
  create(draft: Draft, assignedBy?: Actor) {
    if (
      this.tasks.size >= 64 ||
      this.tasks.has(draft.id) ||
      draft.deps.some((id) => !this.tasks.has(id))
    )
      throw Error("Invalid task, dependency, or task limit");
    const task: Task = { ...draft, status: "todo", owner: null, artifacts: [] };
    this.tasks.set(task.id, task);
    if (assignedBy) this.assignedBy.set(task.id, assignedBy);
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
      const assigner = this.assignedBy.get(task.id);
      if (assigner) {
        this.handoff(assigner.name, actor, task, task);
      } else {
        for (const id of task.deps) {
          const source = this.require(id);
          if (source.owner) this.handoff(source.owner, actor, source, task);
        }
      }
    }
    return task;
  }
  private handoff(from: string, to: Actor, source: Task, destination: Task) {
    if (from === to.name) return;
    // A gate may claim the same prerequisites again after a repair. Only new
    // work (or delivery to a different recipient) needs another transfer.
    const key = JSON.stringify([
      from, to.name, source.id, destination.id, this.completions.get(source.id) ?? 0,
    ]);
    if (this.deliveries.has(key)) return;
    this.deliveries.add(key);
    this.emit(to.name, to.role, "handoff", {
      from, to: to.name, taskId: source.id, title: source.title,
      destinationTaskId: destination.id,
    });
  }
  status(task: Task, status: Status) {
    if (status === "done" && task.status !== status)
      this.completions.set(task.id, (this.completions.get(task.id) ?? 0) + 1);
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
