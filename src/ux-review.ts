import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { UxBrowser, type UxStep } from "./ux-browser.js";

type Viewport = "desktop" | "mobile";
type Frame = { png: Buffer; tree: string };
type Finding = {
  viewport: Viewport;
  steps: UxStep[];
  tree: string;
  actionError?: string;
  replaces?: string;
};
function findingDir(dir: string, bug: string) {
  if (!/^bug-[0-9]+$/.test(bug)) throw Error("Invalid design finding ID");
  return path.join(dir, "ux-review", bug);
}

function readFinding(dir: string, bug: string): Finding {
  return JSON.parse(
    fs.readFileSync(path.join(findingDir(dir, bug), "finding.json"), "utf8"),
  );
}

export function readUxEvidence(dir: string, bug: string): Frame {
  const finding = readFinding(dir, bug);
  return {
    tree: JSON.stringify(finding, null, 2),
    png: fs.readFileSync(path.join(findingDir(dir, bug), "screen.png")),
  };
}

export class UxReview {
  private browser: UxBrowser;
  private busy = false;
  private passDir: string;
  private viewport?: Viewport;
  private steps: UxStep[] = [];
  private frame?: Frame;
  private error?: string;
  private activeReplay?: string;
  private alternateReason?: string;
  private observations = new Set<Viewport>();
  private pending: Set<string>;

  constructor(
    app: string,
    private dir: string,
    private signal: AbortSignal,
    repairedBugIds: string[],
  ) {
    this.browser = new UxBrowser(app, signal);
    this.passDir = path.join(dir, "ux-review", "passes", randomUUID());
    // An unresolved replay can lead to a follow-up repair. Verify the latest
    // ticket in that chain, retaining the earlier reproductions for inspection.
    const recorded = repairedBugIds.filter((id) => /^bug-[0-9]+$/.test(id));
    this.pending = new Set(recorded);
    for (const id of recorded) {
      const { replaces } = readFinding(dir, id);
      if (replaces) this.pending.delete(replaces);
    }
  }

  private async update<T>(action: () => Promise<T>): Promise<T> {
    if (this.busy)
      throw Error(
        "Wait for the current browser action before starting another.",
      );
    this.busy = true;
    try {
      return await action();
    } finally {
      this.busy = false;
    }
  }

  open(viewport: Viewport) {
    return this.update(() => this.startJourney(viewport));
  }

  private async startJourney(viewport: Viewport) {
    this.signal.throwIfAborted();
    this.activeReplay = undefined;
    this.alternateReason = undefined;
    this.steps = [];
    this.frame = undefined;
    this.error = undefined;
    this.viewport = viewport;
    this.frame = await this.browser.open(viewport);
    return this.frame;
  }

  snapshot() {
    return this.update(async () => {
      if (!this.frame) throw Error("Open the app first.");
      this.frame = await this.browser.snapshot();
      return this.frame;
    });
  }

  act(step: UxStep) {
    return this.update(() => this.interact(step));
  }

  private async interact(step: UxStep) {
    if (!this.frame) throw Error("Open the app first.");
    if (this.steps.length >= 48)
      throw Error("Journey step limit reached. Open a fresh journey.");
    if (this.error)
      throw Error(
        "This step failed. File the finding or open a fresh journey.",
      );
    if (!this.alternateReason) this.activeReplay = undefined;
    this.steps.push(step);
    return this.perform(step);
  }

  private async perform(step: UxStep) {
    this.signal.throwIfAborted();
    try {
      this.frame = await this.browser.act(step);
    } catch (error) {
      this.signal.throwIfAborted();
      this.error = String(error).slice(0, 600);
      this.frame = undefined;
      const current = await this.browser.snapshot();
      this.frame = {
        ...current,
        tree: "Step failed: " + this.error + "\n" + current.tree,
      };
    }
    return this.frame;
  }

  private saveObservation(name: string, observation: string) {
    const description = observation.trim();
    if (!description) throw Error("Describe what you actually observed.");
    this.requireFinding();
    const directory = path.join(this.passDir, name);
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "screen.png"), this.frame!.png);
    fs.writeFileSync(
      path.join(directory, "observation.json"),
      JSON.stringify(
        {
          viewport: this.viewport,
          steps: this.steps,
          observation: description,
          tree: this.frame!.tree,
          originalReplayFailure: this.alternateReason,
        },
        null,
        2,
      ),
    );
  }

  observe(observation: string) {
    if (!this.steps.length || this.error)
      throw Error(
        "Complete an interaction on this viewport before recording its outcome.",
      );
    this.saveObservation(this.viewport!, observation);
    this.observations.add(this.viewport!);
  }

  requireFinding() {
    this.signal.throwIfAborted();
    if (this.busy)
      throw Error("Wait for the current browser action to finish.");
    if (!this.viewport || !this.frame)
      throw Error("Open the app and inspect its rendered state first.");
  }

  attach(bug: string): string {
    this.requireFinding();
    const directory = findingDir(this.dir, bug);
    const finding: Finding = {
      viewport: this.viewport!,
      steps: this.steps.slice(),
      tree: this.frame!.tree,
      actionError: this.error,
      replaces: this.activeReplay,
    };
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, "screen.png"), this.frame!.png);
    fs.writeFileSync(
      path.join(directory, "finding.json"),
      JSON.stringify(finding, null, 2),
    );
    this.activeReplay = undefined;
    this.alternateReason = undefined;
    return path.join("ux-review", bug, "finding.json");
  }

  replay(bug: string) {
    return this.update(() => this.reproduce(bug));
  }

  private async reproduce(bug: string) {
    if (!this.pending.has(bug))
      throw Error("No pending verification for " + bug);
    const finding = readFinding(this.dir, bug);
    await this.startJourney(finding.viewport);
    this.activeReplay = bug;
    // Keep the full original sequence if the repair broke an earlier step.
    // A follow-up repair must also restore the remainder of the journey.
    this.steps = finding.steps.slice();
    for (const [i, step] of finding.steps.entries()) {
      await this.perform(step);
      if (this.error) {
        this.frame!.tree =
          "Replay stopped at step " +
          (i + 1) +
          " of " +
          finding.steps.length +
          ". Inspect the state, file a follow-up repair, or retry the same journey manually if the repaired interface changed.\n" +
          this.frame!.tree;
        break;
      }
    }
    return this.frame!;
  }

  retryReplay(bug: string) {
    return this.update(async () => {
      if (!this.pending.has(bug) || this.activeReplay !== bug || !this.error)
        throw Error(
          "A failed replay of this finding is required before tracing an alternate route.",
        );
      const divergence = this.error;
      const frame = await this.startJourney(
        readFinding(this.dir, bug).viewport,
      );
      this.activeReplay = bug;
      this.alternateReason = divergence;
      return frame;
    });
  }

  verify(bug: string, observation: string) {
    if (!this.pending.has(bug) || this.activeReplay !== bug || this.error)
      throw Error(
        "Successfully replay this finding and inspect its outcome before verifying it.",
      );
    if (this.alternateReason && !this.steps.length)
      throw Error(
        "Exercise the repaired path and explain the changed behavior before verifying.",
      );
    this.saveObservation(bug, observation);
    this.pending.delete(bug);
    this.activeReplay = undefined;
    this.alternateReason = undefined;
  }

  needs(): string[] {
    const required: string[] = [];
    for (const viewport of ["desktop", "mobile"] as const) {
      if (!this.observations.has(viewport))
        required.push(
          "Exercise the primary journey on " +
            viewport +
            " and record the observed outcome.",
        );
    }
    for (const id of this.pending)
      required.push(
        "Replay " +
          id +
          " and explicitly verify the repair or file a follow-up finding.",
      );
    return required;
  }

  close() {
    return this.browser.close();
  }
}
