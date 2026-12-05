import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

// The local app-server speaks newline-delimited JSON-RPC. Untrusted protocol
// bodies and stderr can contain file contents or credentials; never log them.
export type RpcMessage = {
  id?: number | string;
  method?: string;
  params?: Record<string, any>;
  result?: any;
  error?: { code?: number; message?: string };
};

function diagnostic(message: string) {
  if (
    /EPERM|operation not permitted|read.only file system|permission denied/i.test(
      message,
    )
  )
    return "The Codex process lacks permission to initialize its local runtime.";
  if (/rate.limit|usage.limit|quota|too many requests/i.test(message))
    return "The ChatGPT account has reached its Codex usage limit.";
  if (/unauthorized|forbidden|login required|authentication/i.test(message))
    return "Check ChatGPT authentication with codex login status.";
  if (/connection|transport|network|dns/i.test(message))
    return "Check the Codex service connection.";
  return "Check the installed Codex CLI and its local configuration.";
}

export function startRpc(cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const disabledFeatures = [
    "shell_tool",
    "unified_exec",
    "multi_agent",
    "multi_agent_v2",
    "apps",
    "plugins",
    "hooks",
    "memories",
    "browser_use",
    "computer_use",
    "in_app_browser",
    "code_mode",
    "code_mode_host",
    "skill_mcp_dependency_install",
    "tool_suggest",
    "view_image",
    "image_generation",
    "in_app_local_automation",
    "goals",
    "sleep_tool",
    "workspace_dependencies",
  ];
  const args = [
    "app-server",
    "--stdio",
    "--enable",
    "skip_host_skill_discovery",
    ...disabledFeatures.flatMap((f) => ["--disable", f]),
    "-c",
    'model_provider="openai"',
    "-c",
    'web_search="disabled"',
    "-c",
    "project_doc_max_bytes=0",
    "-c",
    "mcp_servers={}",
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "HOME",
    "USER",
    "PATH",
    "SHELL",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "CODEX_HOME",
    "SYSTEMROOT",
    "USERPROFILE",
    "TEMP",
    "TMP",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const child = spawn(process.env.FACTORY_CODEX_BIN ?? "codex", args, {
    cwd,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (s: string) => {
    stderr = (stderr + s).slice(-4096);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  let exited = false;
  const stopped = new Promise<void>((resolve) =>
    child.once("close", () => {
      exited = true;
      resolve();
    }),
  );
  child.on("error", () => {
    lines.close();
  });
  child.stdin.on("error", () => lines.close());
  function kill() {
    if (exited || !child.pid) return;
    try {
      if (process.platform === "win32") child.kill("SIGKILL");
      else process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
  const abort = () => {
    kill();
    lines.close();
  };
  signal.addEventListener("abort", abort, { once: true });
  let nextId = 1;
  function send(message: RpcMessage) {
    signal.throwIfAborted();
    if (child.stdin.destroyed)
      throw Error("Codex app-server stopped. " + diagnostic(stderr));
    child.stdin.write(JSON.stringify(message) + "\n");
  }
  async function read(): Promise<RpcMessage> {
    signal.throwIfAborted();
    const line = await iterator.next();
    signal.throwIfAborted();
    if (line.done)
      throw Error("Codex app-server stopped. " + diagnostic(stderr));
    try {
      return JSON.parse(line.value);
    } catch {
      throw Error("Invalid JSON from Codex app-server");
    }
  }
  async function request(
    method: string,
    params: unknown,
    intercept: (message: RpcMessage) => Promise<void>,
  ) {
    const id = nextId++;
    send({ id, method, params: params as Record<string, unknown> });
    while (true) {
      const message = await read();
      if (!message.method && message.id === id) {
        if (message.error)
          throw Error(
            "Codex " +
              method +
              " failed. " +
              diagnostic(message.error.message ?? ""),
          );
        return message.result;
      }
      await intercept(message);
    }
  }
  async function close() {
    signal.removeEventListener("abort", abort);
    lines.close();
    kill();
    await stopped;
  }
  return { send, read, request, close };
}

export function turnFailure(message: string) {
  return Error("Codex role turn failed. " + diagnostic(message));
}
