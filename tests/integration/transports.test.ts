/**
 * tests/integration/transports.test.ts
 *
 * The server as a child process, with the local stub of SAP on 127.0.0.1: both protocol generations with
 * and without sign-in, its settings from a `.env` file, and what it writes. Nothing goes to stdout, and
 * stderr has one JSON object per line, whatever happens.
 */

import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";
import { connectClient, listening, spawnEntry, type SpawnedEntry } from "../support/spawn-entry.js";
import { startStubSap, type StubSap } from "../support/stub-sap.js";

// Windows has no signals: kill() ends the child without running its shutdown handler.
const signals = process.platform !== "win32";
const OPEN = { MCP_ALLOW_UNAUTHENTICATED: "true" };
const PACKAGES = { name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages" } };

let stub: StubSap;
let proc: SpawnedEntry | undefined;

beforeAll(async () => {
  stub = await startStubSap();
  stub.route("GET", "/api/v1/IntegrationPackages", {
    kind: "json",
    body: { d: { results: [{ Id: "PKG_FROM_STUB" }] } },
  });
});
afterAll(async () => {
  await stub.close();
});
afterEach(async () => {
  await proc?.stop();
  proc = undefined;
});

function expectJsonLines(text: string): Array<Record<string, unknown>> {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  expect(lines.length).toBeGreaterThan(0);
  return lines.map((line) => {
    expect(() => JSON.parse(line) as unknown, line).not.toThrow();
    return JSON.parse(line) as Record<string, unknown>;
  });
}

const preload = (code: string) => ({ NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(code)}` });

describe("a client", () => {
  const audience = "https://mcp.example.test/mcp";
  let issuer: TestIssuer;
  beforeAll(async () => {
    issuer = await startTestIssuer({ audience });
  });
  afterAll(async () => {
    await issuer.close();
  });

  it.each([
    ["of MCP 2026-07-28", { versionNegotiation: { mode: "auto" as const } }, "2026-07-28"],
    ["of an earlier revision", {}, "2025-11-25"],
  ])("%s is served with and without sign-in", async (_which, options, revision) => {
    for (const [settings, token] of [
      [OPEN, undefined],
      [{ MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: audience }, await issuer.sign({ scope: "sap.read" })],
    ] as const) {
      proc = await spawnEntry({ SAP_CPI_URL: stub.url, ...settings });
      const client = await connectClient(proc, token, new Client({ name: "http-smoke", version: "1" }, options));
      expect(client.getNegotiatedProtocolVersion()).toBe(revision);
      // N9: serverInfo.version is the package version (main reported a hard-coded "1.0.0").
      const { version } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
        version: string;
      };
      expect(client.getServerVersion()).toMatchObject({ name: "sap-integration-suite", version });
      expect((await client.listTools()).tools).toHaveLength(19);
      expect(JSON.stringify((await client.callTool(PACKAGES)).content)).toContain("PKG_FROM_STUB");
      await client.close();
      await proc.stop();
      const records = expectJsonLines(proc.stderr());
      expect(records.filter(({ event }) => event === "server.listening")).toHaveLength(1);
      expect(records.some((r) => r["event"] === "tool.call" && r["toolName"] === PACKAGES.name)).toBe(true);
      expect(proc.stdout()).toBe("");
    }
  });
});

it("reads its settings from a .env file, and prints nothing about it", async () => {
  // Up to 2.0.1, dotenv wrote debug output and its "injecting env" message to stdout.
  const dir = mkdtempSync(path.join(tmpdir(), "sap-mcp-env-"));
  const envFile = path.join(dir, "test.env");
  writeFileSync(envFile, `SAP_CPI_URL=${stub.url}\nMCP_ALLOW_UNAUTHENTICATED=true\n`);
  try {
    proc = await spawnEntry({
      DOTENV_CONFIG_PATH: envFile,
      DOTENV_CONFIG_DEBUG: "true",
      DOTENV_CONFIG_QUIET: "false",
    });
    const client = await connectClient(proc);
    // Cloud Integration is configured only in the file.
    expect((await client.listTools()).tools).toHaveLength(19);
    await client.close();
  } finally {
    await proc?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  expect(proc.stdout()).toBe("");
  expectJsonLines(proc.stderr());
});

// Express 5 calls the callback of `listen` with the error as well, and that looked like success.
it.each([
  ["PORT", "PORT or MCP_PORT, and HOST"],
  ["MCP_METRICS_PORT", "MCP_METRICS_PORT and MCP_METRICS_HOST"],
])("ends when another program has the port of %s, and names the settings", async (setting, settings) => {
  const other = createServer().listen(0, "127.0.0.1");
  await once(other, "listening");
  const { port } = other.address() as AddressInfo;
  try {
    proc = await spawnEntry({ ...OPEN, SAP_CPI_URL: stub.url, [setting]: String(port) });
    expect(await proc.exited).toBe(1);
  } finally {
    other.close();
  }
  const lines = expectJsonLines(proc.stderr());
  expect(lines.at(-1)).toMatchObject({ level: "error", event: "server.fatal" });
  expect(lines.at(-1)?.["message"]).toContain(`port ${port} of 127.0.0.1 (${settings}): listen EADDRINUSE`);
  expect(lines.filter(({ event }) => event === "server.listening")).toEqual([]);
});

describe("the log", () => {
  it("names a setting that reduces protection, and the end where there are signals", async () => {
    proc = await spawnEntry(OPEN);
    await listening(proc);
    await proc.stop();
    expect(proc.stdout()).toBe("");
    const records = expectJsonLines(proc.stderr());
    expect(
      records.some((r) => r["level"] === "warn" && String(r["message"]).includes("MCP_ALLOW_UNAUTHENTICATED")),
    ).toBe(true);
    expect(records.some((r) => r["event"] === "server.shutdown")).toBe(signals);
  });

  // Node 24 gives the second one for a request over HTTP to `http://a:b/secret-marker`, with or without sign-in.
  it.runIf(signals)("has a warning of Node as one line of JSON", async () => {
    const second = `"The URL http://a:b/secret-marker is invalid.", "DeprecationWarning", "DEP0170"`;
    // Other code in the process can emit what isn't an error, and listen for warnings itself.
    const warns = `process.on("warning", (warning) => console.error(JSON.stringify({ event: "seen", name: warning?.name })));
      process.on("SIGUSR2", () => {
        process.emit("warning", undefined);
        process.emit("warning", "only a text");
        process.emitWarning("made up");
        process.emitWarning(${second});
      });`;
    proc = await spawnEntry({ ...OPEN, SAP_CPI_URL: stub.url, ...preload(warns) });
    await listening(proc);
    proc.child.kill("SIGUSR2");
    expect(await proc.waitForStderr(/DEP0170/)).toBe(true);
    await proc.stop();
    expect(await proc.exited).toBe(0);
    const lines = expectJsonLines(proc.stderr());
    expect(lines.filter(({ event }) => event === "node.warning")).toMatchObject([
      { level: "warn", name: "Warning", message: "made up" },
      { level: "warn", name: "DeprecationWarning", code: "DEP0170" },
    ]);
    expect(lines.filter(({ event }) => event === "seen")).toHaveLength(4);
    expect(proc.stderr()).not.toContain("secret-marker");
  });

  it.runIf(signals)("has no warning of Node with NODE_NO_WARNINGS=1", async () => {
    const warns = `process.on("SIGUSR2", () => {
      process.emitWarning("made up");
      setImmediate(() => console.error('{"event":"warned"}'));
    });`;
    proc = await spawnEntry({ ...OPEN, SAP_CPI_URL: stub.url, NODE_NO_WARNINGS: "1", ...preload(warns) });
    await listening(proc);
    proc.child.kill("SIGUSR2");
    expect(await proc.waitForStderr(/"event":"warned"/)).toBe(true);
    await proc.stop();
    expect(await proc.exited).toBe(0);
    expect(expectJsonLines(proc.stderr()).filter(({ event }) => event === "node.warning")).toEqual([]);
  });

  it.runIf(signals)("has an error that nobody caught as one line, and the process ends", async () => {
    // The stack names the module, whose address is its text here.
    const error = 'Object.assign(new Error("made up"), { password: "s3" + "cret" })';
    const fails = `process.on("SIGUSR2", () => { throw ${error}; });`;
    proc = await spawnEntry({ ...OPEN, SAP_CPI_URL: stub.url, ...preload(fails) });
    await listening(proc);
    proc.child.kill("SIGUSR2");
    expect(await proc.exited).toBe(1);
    const last = expectJsonLines(proc.stderr()).at(-1);
    expect(last).toMatchObject({ level: "error", event: "server.fatal" });
    expect(last?.["message"]).toMatch(/^Error: made up\n +at /);
    expect(proc.stderr()).not.toContain("s3cret");
  });
});
