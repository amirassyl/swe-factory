import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export function validFile(name: string) {
  return (
    name.length <= 180 &&
    name.split("/").every((part) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(part))
  );
}
export function buildFile(name: string) {
  return (
    validFile(name) &&
    (name === "src/worker.js" ||
      /^public\/.+\.(html|css|js|json|svg|txt|webmanifest)$/.test(name) ||
      /^tests\/.+\.json$/.test(name))
  );
}
export function git(cwd: string, ...args: string[]) {
  return execFileSync(
    "git",
    [
      "-c",
      "user.name=SWE Factory",
      "-c",
      "user.email=factory@localhost",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 20000,
    },
  );
}
export function initApp(dir: string, run: string) {
  const app = path.join(dir, "app");
  fs.mkdirSync(app);
  fs.mkdirSync(path.join(app, "public"));
  fs.writeFileSync(
    path.join(app, "wrangler.json"),
    JSON.stringify(
      {
        name:
          "swe-" +
          run
            .toLowerCase()
            .replace(/[^a-z0-9-]/g, "-")
            .slice(-45),
        compatibility_date: "2026-01-01",
        assets: { directory: "./public" },
      },
      null,
      2,
    ),
  );
  const harness = path.join(app, ".factory");
  fs.mkdirSync(harness);
  for (const file of ["app-page.ts", "gates.ts", "worker.ts", "workspace.ts", "check.ts"])
    fs.copyFileSync(
      path.join(import.meta.dirname, file),
      path.join(harness, file),
    );
  const dependencies: Record<string, string> = {};
  const factoryRoot = path.resolve(import.meta.dirname, "..");
  for (const pkg of ["tsx", "@playwright/test", "miniflare", "zod"])
    dependencies[pkg] = JSON.parse(
      fs.readFileSync(
        path.join(factoryRoot, "node_modules", pkg, "package.json"),
        "utf8",
      ),
    ).version;
  fs.writeFileSync(
    path.join(app, "package.json"),
    JSON.stringify(
      {
        name: "generated-app",
        private: true,
        type: "module",
        scripts: { test: "node --import tsx .factory/check.ts" },
        devDependencies: dependencies,
      },
      null,
      2,
    ),
  );
  git(app, "init", "-b", "main");
  git(app, "add", "wrangler.json", "package.json", ".factory");
  git(app, "commit", "-m", "Initialize Worker assets");
  return app;
}

export function configureWorker(app: string) {
  if (!fs.existsSync(path.join(app, "src/worker.js"))) return;
  const file = path.join(app, "wrangler.json");
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  config.main = "src/worker.js";
  config.no_bundle = true;
  config.find_additional_modules = false;
  config.assets.run_worker_first = ["/api/*"];
  config.kv_namespaces = [{ binding: "DATA" }];
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}
