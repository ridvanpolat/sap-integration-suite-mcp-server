/**
 * tests/integration/hanging-drive.test.ts
 *
 * Credentials on a network drive that doesn't answer (docs/adr/0020, section 3): no command waits for it
 * without a word, and a server that runs can still be stopped. Node waits for its threads before it ends,
 * and one of them waits for the drive.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnEntry, type SpawnedEntry } from "../support/spawn-entry.js";

describe.skipIf(process.platform === "win32")("a drive that hangs", () => {
  let folder: string;
  beforeAll(() => {
    folder = mkdtempSync(path.join(tmpdir(), "hanging-drive-"));
  });
  afterAll(() => rmSync(folder, { recursive: true }));
  /** Opening a pipe that nobody writes to waits, as opening a file on such a drive does. */
  const hang = (file: string) => {
    rmSync(file, { force: true });
    execFileSync("mkfifo", [file]);
  };
  const env = (file: string) => {
    // The deadlines are 5 and 30 seconds, which is longer than a test should take.
    const soon = "const all = AbortSignal.timeout; AbortSignal.timeout = (ms) => all.call(AbortSignal, ms / 50);";
    return {
      NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(soon)}`,
      SAP_CPI_URL: "https://acme.it-cpi001.example.test/api/v1",
      // Nobody listens there.
      SAP_CPI_TOKEN_URL: "https://127.0.0.1:9/oauth/token",
      SAP_CPI_CLIENT_ID: "sb-acme",
      SAP_CPI_CLIENT_SECRET_FILE: file,
      SAP_RETRY_MAX_ATTEMPTS: "1",
      MCP_ALLOW_UNAUTHENTICATED: "true",
    };
  };
  const ends = ({ exited }: SpawnedEntry) =>
    Promise.race([exited.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 10_000))]);

  it("stops every command at its start, and each says which file it waits for", async () => {
    const file = path.join(folder, "at-the-start");
    hang(file);
    const reason = "SAP_CPI_CLIENT_SECRET_FILE: the file can't be read in time";
    const commands = [["src/index.ts"], ["src/streamable-http.ts"], ["src/index.ts", "--check"]] as const;
    await Promise.all(
      commands.map(async ([entry, ...args]) => {
        const command = await spawnEntry(entry, env(file), { args });
        try {
          expect(await ends(command), `${entry} ${args.join(" ")} ends`).toBe(true);
          expect(args.length > 0 ? command.stdout() : command.stderr()).toContain(reason);
        } finally {
          command.child.kill("SIGKILL");
        }
      }),
    );
  }, 40_000);

  /** Starts a server, lets the drive hang, and makes a call that needs the secret from it. */
  const callWhileItHangs = async (file: string, settings: Record<string, string>) => {
    writeFileSync(file, "s3cret");
    const server = await spawnEntry("src/index.ts", settings);
    expect(await server.waitForStderr(/"event":"server\.started"/, 30_000)).toBe(true);
    hang(file);
    const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tests", version: "1" } };
    const call = { name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "acme" } };
    for (const message of [
      { id: 1, method: "initialize", params },
      { method: "notifications/initialized" },
      { id: 2, method: "tools/call", params: call },
    ]) {
      server.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    }
    return server;
  };

  it("doesn't keep a running server from ending", async () => {
    const file = path.join(folder, "while-it-runs");
    const server = await callWhileItHangs(file, env(file));
    try {
      expect(await server.waitForStderr(/"event":"sap\.credentials".*"state":"failing"/)).toBe(true);
      expect(await server.waitForStderr(/"event":"tool\.call"/)).toBe(true);
      server.child.stdin?.end();
      expect(await ends(server)).toBe(true);
    } finally {
      server.child.kill("SIGKILL");
    }
  }, 60_000);

  it("doesn't either while the server still waits for the files", async () => {
    const file = path.join(folder, "for-a-moment");
    // With the real deadline of five seconds, so that the server is stopped before it.
    const { NODE_OPTIONS: _soon, ...settings } = env(file);
    const server = await callWhileItHangs(file, settings);
    try {
      expect(await server.waitForStderr(/"state":"failing"/, 1_000)).toBe(false);
      server.child.stdin?.end();
      expect(await ends(server)).toBe(true);
      expect(server.stderr()).not.toContain('"state":"failing"');
      expect(server.stderr()).toMatch(/"event":"server\.killed".*credentials/);
    } finally {
      server.child.kill("SIGKILL");
    }
  }, 60_000);

  it("doesn't either when the client is gone or the server has failed", async () => {
    const ways: Array<[name: string, stop: (server: SpawnedEntry) => void, fatal: number]> = [
      ["client", ({ child }) => [child.stdin, child.stdout, child.stderr].forEach((pipe) => pipe?.destroy()), 0],
      ["server", ({ child }) => child.kill("SIGUSR2"), 1],
    ];
    const fails = 'process.on("SIGUSR2", () => setInterval(() => { throw new Error("made up"); }, 10));';
    const NODE_OPTIONS = `--import data:text/javascript,${encodeURIComponent(fails)}`;
    await Promise.all(
      ways.map(async ([name, stop, fatal]) => {
        const file = path.join(folder, `without-${name}`);
        const server = await callWhileItHangs(file, { ...env(file), NODE_OPTIONS });
        try {
          expect(await server.waitForStderr(/"state":"failing"/, 1_000)).toBe(false);
          stop(server);
          expect(await ends(server), name).toBe(true);
          expect(server.stderr().match(/"event":"server\.fatal"/g) ?? [], name).toHaveLength(fatal);
        } finally {
          server.child.kill("SIGKILL");
        }
      }),
    );
  }, 60_000);
});
