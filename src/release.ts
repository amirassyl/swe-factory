import path from "node:path";
import fs from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { configureWorker, git } from "./workspace.js";
const exec = promisify(execFile);
export async function release(
  app: string,
  run: string,
  deploy: boolean,
  github: boolean,
  signal: AbortSignal,
) {
  configureWorker(app);
  git(app, "add", "wrangler.json");
  if (git(app, "diff", "--cached", "--name-only").trim())
    git(app, "commit", "-m", "Configure Worker API and static assets");
  let url = "/preview/" + encodeURIComponent(run) + "/";
  let pr: string | undefined;
  const opts = {
    cwd: app,
    signal,
    timeout: 90000,
    env: { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" },
  };
  if (deploy) {
    const bin = path.resolve(
      import.meta.dirname,
      "../node_modules/.bin/wrangler",
    );
    const { stdout } = await exec(
      bin,
      ["deploy", "--config", "wrangler.json"],
      opts,
    );
    const deployed = stdout.match(
      /https:\/\/[a-z0-9.-]+\.workers\.dev\b/i,
    )?.[0];
    if (!deployed) throw Error("Wrangler did not return a deployment URL");
    const response = await fetch(deployed, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    });
    if (response.status !== 200)
      throw Error("Deployment failed the HTTP 200 smoke check");
    url = deployed;
  }
  if (github) {
    const name = JSON.parse(
      fs.readFileSync(path.join(app, "wrangler.json"), "utf8"),
    ).name;
    const gh = (...args: string[]) => exec("gh", args, opts);
    const tip = git(app, "rev-parse", "HEAD").trim();
    const base = git(app, "rev-list", "--max-parents=0", "HEAD").trim();
    git(app, "branch", "shipped-app", tip);
    // Push the scaffold as the PR base, preserving the complete local main.
    await gh(
      "repo",
      "create",
      name,
      "--private",
      "--source",
      app,
      "--remote",
      "origin",
    );
    await exec(
      "git",
      [
        "push",
        "origin",
        base + ":refs/heads/main",
        "shipped-app:refs/heads/shipped-app",
      ],
      opts,
    );
    const result = await gh(
      "pr",
      "create",
      "--base",
      "main",
      "--head",
      "shipped-app",
      "--title",
      "Ship generated app",
      "--body",
      "Generated app with verified acceptance checks.",
    );
    pr = result.stdout.trim();
  }
  return { url, pr };
}
