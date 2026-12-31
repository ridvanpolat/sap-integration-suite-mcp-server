/**
 * tests/support/spawn-entry.ts
 *
 * Launches the server (src/streamable-http.ts) as a child process through tsx,
 * so it is tested exactly as an operator runs it, and connects clients to it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { devNull } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const ENTRY = "src/streamable-http.ts";
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Environment keys removed from the child so the developer's shell cannot leak in. */
const SCRUBBED_PREFIXES = ["SAP_", "MCP_", "HOST", "PORT", "LOG_", "OTEL_", "DOTENV_"];

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export interface SpawnedEntry {
  child: ChildProcess;
  port: number;
  baseUrl: string;
  stdout: () => string;
  stderr: () => string;
  /** Resolves with the exit code once the process ends. */
  exited: Promise<number | null>;
  /** Resolves true once `pattern` appears on stderr, false if the process exits first or on timeout. */
  waitForStderr: (pattern: RegExp, timeoutMs?: number) => Promise<boolean>;
  stop: () => Promise<void>;
}

export async function spawnEntry(
  env: Record<string, string>,
  options: { port?: number; args?: readonly string[] } = {},
): Promise<SpawnedEntry> {
  const port = options.port ?? (await freePort());
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SCRUBBED_PREFIXES.some((p) => key.startsWith(p))) continue;
    if (key === "NODE_ENV" || key.startsWith("VITEST")) continue;
    childEnv[key] = value;
  }
  Object.assign(childEnv, { PORT: String(port), NODE_ENV: "production", DOTENV_CONFIG_PATH: devNull }, env);

  const child = spawn(process.execPath, ["--import", "tsx", ENTRY, ...(options.args ?? [])], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let out = "";
  let err = "";
  const stderrListeners = new Set<() => void>();
  child.stdout?.setEncoding("utf8").on("data", (d: string) => (out += d));
  child.stderr?.setEncoding("utf8").on("data", (d: string) => {
    err += d;
    for (const l of stderrListeners) l();
  });

  const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
  let hasExited = false;
  void exited.then(() => {
    hasExited = true;
    for (const l of stderrListeners) l();
  });

  const waitForStderr = (pattern: RegExp, timeoutMs = 15_000): Promise<boolean> =>
    new Promise((resolve) => {
      const check = () => {
        if (pattern.test(err)) return finish(true);
        if (hasExited) return finish(false);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      const finish = (value: boolean) => {
        clearTimeout(timer);
        stderrListeners.delete(check);
        resolve(value);
      };
      stderrListeners.add(check);
      check();
    });

  return {
    child,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    stdout: () => out,
    stderr: () => err,
    exited,
    waitForStderr,
    stop: async () => {
      if (!hasExited) {
        child.kill("SIGTERM");
        const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
        await exited;
        clearTimeout(timer);
      }
    },
  };
}

/** Resolves once the server listens, whatever its log level. */
export async function listening({ baseUrl, exited, stderr }: SpawnedEntry): Promise<void> {
  let ended = false;
  void exited.then(() => (ended = true));
  const deadline = Date.now() + 30_000;
  for (;;) {
    const answer = await fetch(`${baseUrl}/livez`).catch(() => undefined);
    await answer?.body?.cancel();
    if (answer?.ok) return;
    if (ended || Date.now() > deadline) throw new Error(`The server doesn't listen:\n${stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Connects a client once the server listens. Without a token it doesn't sign in. */
export async function connectClient(
  entry: SpawnedEntry,
  token?: string,
  client = new Client({ name: "tests", version: "1" }),
): Promise<Client> {
  await listening(entry);
  const headers: Record<string, string> = token === undefined ? {} : { Authorization: `Bearer ${token}` };
  const url = new URL(`${entry.baseUrl}/mcp`);
  await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers } }));
  return client;
}
