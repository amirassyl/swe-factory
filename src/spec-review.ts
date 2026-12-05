import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export interface SpecDraft {
  revision: number;
  request: string;
  behaviors: string[];
  assumptions: string[];
}

const revision = z.number().int().positive();
const decisionSchema = z.discriminatedUnion("action", [
  z.object({ revision, action: z.literal("approve") }),
  z.object({ revision, action: z.literal("revise"), feedback: z.string().trim().min(1).max(8000) }),
]);
type Decision = z.infer<typeof decisionSchema>;

export class ReviewConflict extends Error {}

function draftPath(dir: string) {
  return path.join(dir, "spec-review.json");
}

function decisionPath(dir: string, revision: number) {
  return path.join(dir, `spec-decision-${revision}.json`);
}

function read<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

// Publish only complete documents. An immutable decision per revision lets
// the dashboard and CLI race safely even when running in different processes.
function publish(file: string, value: unknown, exclusive = false) {
  const temp = file + "." + randomUUID();
  fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx" });
  try {
    if (exclusive) fs.linkSync(temp, file);
    else fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function readReview(dir: string) {
  const draft = read<SpecDraft & { ownerPid: number }>(draftPath(dir));
  if (!draft) return null;
  const decision = read<Decision>(decisionPath(dir, draft.revision));
  const { ownerPid, ...details } = draft;
  if (!decision) {
    // An interrupted run cannot consume approvals after its process exits.
    try {
      process.kill(ownerPid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return null;
      throw error;
    }
  }
  return { ...details, status: decision?.action ?? ("pending" as const) };
}

// True when a draft is still undecided but the run that wrote it has exited,
// for example because the dashboard process restarted.
export function reviewOrphaned(dir: string) {
  const draft = read<SpecDraft & { ownerPid: number }>(draftPath(dir));
  if (!draft || read<Decision>(decisionPath(dir, draft.revision))) return false;
  try {
    process.kill(draft.ownerPid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

export function decideReview(dir: string, input: unknown) {
  const decision = decisionSchema.parse(input);
  const current = readReview(dir);
  if (current?.revision !== decision.revision || current.status !== "pending")
    throw new ReviewConflict("This draft is no longer awaiting a decision.");
  try {
    publish(decisionPath(dir, decision.revision), decision, true);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new ReviewConflict("This draft already has a decision.");
    throw error;
  }
}

export async function reviewSpec(dir: string, draft: SpecDraft, signal: AbortSignal): Promise<Decision> {
  signal.throwIfAborted();
  publish(draftPath(dir), { ...draft, ownerPid: process.pid });
  try {
    for (;;) {
      signal.throwIfAborted();
      const decision = read<Decision>(decisionPath(dir, draft.revision));
      if (decision) return decision;
      await delay(200, undefined, { signal });
    }
  } catch (error) {
    fs.rmSync(draftPath(dir), { force: true });
    throw error;
  }
}
