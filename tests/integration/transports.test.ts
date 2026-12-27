/**
 * tests/integration/transports.test.ts
 *
 * Transport integration tests with the entry points as child processes and
 * the local stub SAP server (127.0.0.1):
 *   - STDIO: initialize, tools/list and a tool call over stdin/stdout; stdout
 *     carries only JSON-RPC frames; the process exits when the client is gone.
 *   - Streamable HTTP: authenticated initialize and one tool call.
 *   - Every transport writes only JSON lines to stderr.
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { spawnEntry, type SpawnedEntry } from "../support/spawn-entry.js";
import { startStubSap, type StubSap } from "../support/stub-sap.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";

let stub: StubSap;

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

function expectJsonLines(text: string): Array<Record<string, unknown>> {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  expect(lines.length).toBeGreaterThan(0);
  return lines.map((line) => {
    expect(() => JSON.parse(line) as unknown, line).not.toThrow();
    return JSON.parse(line) as Record<string, unknown>;
  });
}

/** Tries again as well if the probe fails: a long answer arrives in pieces, and half a line is no JSON yet. */
const waitFor = <T>(probe: () => T | undefined): Promise<T> =>
  vi.waitFor(
    () => {
      const value = probe();
      if (value === undefined) throw new Error("timed out");
      return value;
    },
    { timeout: 10_000, interval: 25 },
  );

describe("STDIO transport (subprocess)", () => {
  it("speaks JSON-RPC on stdout only, logs JSON on stderr and exits when stdin closes", async () => {
    const proc = await spawnEntry("src/index.ts", { SAP_CPI_URL: stub.url, LOG_LEVEL: "info" });
    try {
      const send = (message: unknown) => proc.child.stdin?.write(`${JSON.stringify(message)}\n`);
      const responses = () =>
        proc
          .stdout()
          .split("\n")
          .filter((l) => l.trim())
          .map(
            (l) =>
              JSON.parse(l) as { id?: number; result?: Record<string, unknown>; method?: string; params?: unknown },
          );
      const response = (id: number) => waitFor(() => responses().find((m) => m.id === id));

      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-test", version: "1" } },
      });
      const init = await response(1);
      // N9: serverInfo.version is the package version (main reported a hard-coded "1.0.0").
      const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
        version: string;
      };
      expect(init.result?.["serverInfo"]).toMatchObject({ name: "sap-integration-suite", version: pkg.version });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });

      send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      const list = await response(2);
      expect((list.result?.["tools"] as unknown[]).length).toBe(19);

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages" } },
      });
      const call = await response(3);
      expect(JSON.stringify(call.result)).toContain("PKG_FROM_STUB");

      // Every stdout line is a JSON-RPC 2.0 message: no stray output.
      for (const line of proc
        .stdout()
        .split("\n")
        .filter((l) => l.trim())) {
        expect((JSON.parse(line) as { jsonrpc?: string }).jsonrpc).toBe("2.0");
      }

      // One log notification: the start-up event as an object (main sent a sentence).
      expect(
        responses()
          .filter((m) => m.method === "notifications/message")
          .map((m) => m.params),
      ).toEqual([
        {
          level: "info",
          logger: "sap-integration-suite",
          data: { event: "server.connected", transport: "stdio", domains: ["cloud-integration"] },
        },
      ]);

      proc.child.stdin?.end();
      expect(await Promise.race([proc.exited, new Promise((r) => setTimeout(() => r("running"), 5_000))])).toBe(0);
      const records = expectJsonLines(proc.stderr());
      expect(records.some((r) => r["event"] === "tool.call" && r["toolName"] === "sap_cpi_query_entities")).toBe(true);
    } finally {
      await proc.stop();
    }
  });

  /** The exit code, or "running" if the process is still there after a while. */
  const endOf = (proc: SpawnedEntry) =>
    Promise.race([proc.exited, new Promise((resolve) => setTimeout(() => resolve("running"), 5_000))]);

  it("exits after a message that is too large to read, also while it serves metrics", async () => {
    const proc = await spawnEntry("src/index.ts", { SAP_CPI_URL: stub.url, MCP_METRICS_PORT: "0" });
    try {
      expect(await proc.waitForStderr(/"event":"server\.started"/)).toBe(true);
      // The server stops reading in the middle of it.
      proc.child.stdin?.on("error", () => undefined);
      proc.child.stdin?.write("x".repeat(11 * 1024 * 1024));
      expect(await endOf(proc)).toBe(0);
      const events = expectJsonLines(proc.stderr()).map(({ event }) => event);
      expect(events.slice(-2)).toEqual(["stdio.error", "server.shutdown"]);
    } finally {
      await proc.stop();
    }
  });

  it("exits if its client has left during the start", async () => {
    // The listener for metrics has to look its name up, which takes a while here.
    const slow = `import dns from "node:dns"; const { lookup } = dns; dns.lookup = (...a) => setTimeout(lookup, 700, ...a);`;
    const proc = await spawnEntry("src/index.ts", {
      SAP_CPI_URL: stub.url,
      MCP_METRICS_PORT: "0",
      MCP_METRICS_HOST: "localhost",
      NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(slow)}`,
    });
    try {
      proc.child.stdin?.end();
      expect(await proc.waitForStderr(/"event":"server\.started"/)).toBe(true);
      expect(await endOf(proc)).toBe(0);
      expect(proc.stderr()).toMatch(/"event":"server\.shutdown".*stdin closed by the client/);
    } finally {
      await proc.stop();
    }
  });

  // Node 24 gives the second one for a request over HTTP to `http://a:b/secret-marker`, with or without sign-in.
  it.skipIf(process.platform === "win32")("writes a warning of Node as one line of JSON", async () => {
    const second = `"The URL http://a:b/secret-marker is invalid.", "DeprecationWarning", "DEP0170"`;
    // Other code in the process can emit what isn't an error, and listen for warnings itself.
    const warns = `process.on("warning", (warning) => console.error(JSON.stringify({ event: "seen", name: warning?.name })));
      process.on("SIGUSR2", () => {
        process.emit("warning", undefined);
        process.emit("warning", "only a text");
        process.emitWarning("made up");
        process.emitWarning(${second});
      });`;
    const NODE_OPTIONS = `--import data:text/javascript,${encodeURIComponent(warns)}`;
    const proc = await spawnEntry("src/index.ts", { SAP_CPI_URL: stub.url, NODE_OPTIONS });
    try {
      expect(await proc.waitForStderr(/"event":"server\.started"/)).toBe(true);
      proc.child.kill("SIGUSR2");
      expect(await proc.waitForStderr(/DEP0170/)).toBe(true);
      proc.child.stdin?.end();
      expect(await proc.exited).toBe(0);
      const lines = expectJsonLines(proc.stderr());
      expect(lines.filter(({ event }) => event === "node.warning")).toMatchObject([
        { level: "warn", name: "Warning", message: "made up" },
        { level: "warn", name: "DeprecationWarning", code: "DEP0170" },
      ]);
      expect(lines.filter(({ event }) => event === "seen")).toHaveLength(4);
      expect(proc.stderr()).not.toContain("secret-marker");
    } finally {
      await proc.stop();
    }
  });

  it.skipIf(process.platform === "win32")("writes no warning of Node with NODE_NO_WARNINGS=1", async () => {
    const warns = `process.on("SIGUSR2", () => {
      process.emitWarning("made up");
      setImmediate(() => console.error('{"event":"warned"}'));
    });`;
    const NODE_OPTIONS = `--import data:text/javascript,${encodeURIComponent(warns)}`;
    const proc = await spawnEntry("src/index.ts", { SAP_CPI_URL: stub.url, NODE_NO_WARNINGS: "1", NODE_OPTIONS });
    try {
      expect(await proc.waitForStderr(/"event":"server\.started"/)).toBe(true);
      proc.child.kill("SIGUSR2");
      expect(await proc.waitForStderr(/"event":"warned"/)).toBe(true);
      proc.child.stdin?.end();
      expect(await proc.exited).toBe(0);
      expect(expectJsonLines(proc.stderr()).filter(({ event }) => event === "node.warning")).toEqual([]);
    } finally {
      await proc.stop();
    }
  });

  // Windows doesn't tell a process that nobody reads its pipe, and it has no SIGUSR2.
  describe.skipIf(process.platform === "win32")("exits by itself", () => {
    it("when the client closes stdout and leaves stdin open, also while it serves metrics", async () => {
      const proc = await spawnEntry("src/index.ts", { SAP_CPI_URL: stub.url, MCP_METRICS_PORT: "0" });
      try {
        expect(await proc.waitForStderr(/"event":"server\.started"/)).toBe(true);
        proc.child.stdout?.destroy();
        proc.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
        expect(await proc.waitForStderr(/"event":"server\.shutdown".*stdout closed by the client/)).toBe(true);
        expect(await proc.exited).toBe(0);
      } finally {
        await proc.stop();
      }
    });

    it("after an error that nobody caught, which is one line in the log", async () => {
      // The stack names the module, whose address is its text here.
      const error = 'Object.assign(new Error("made up"), { password: "s3" + "cret" })';
      const fails = `process.on("SIGUSR2", () => { throw ${error}; });`;
      const NODE_OPTIONS = `--import data:text/javascript,${encodeURIComponent(fails)}`;
      const proc = await spawnEntry("src/index.ts", { SAP_CPI_URL: stub.url, NODE_OPTIONS });
      try {
        expect(await proc.waitForStderr(/"event":"server\.started"/)).toBe(true);
        proc.child.kill("SIGUSR2");
        expect(await proc.exited).toBe(1);
        const last = expectJsonLines(proc.stderr()).at(-1);
        expect(last).toMatchObject({ level: "error", event: "server.fatal" });
        expect(last?.["message"]).toMatch(/^Error: made up\n +at /);
        expect(proc.stderr()).not.toContain("s3cret");
      } finally {
        await proc.stop();
      }
    });
  });
});

describe("STDIO transport, MCP 2026-07-28 (subprocess)", () => {
  /** The per-request envelope of the revision: what `initialize` used to negotiate once. */
  const meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "stdio-modern-test", version: "1" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  type Frame = {
    jsonrpc?: string;
    id?: number;
    method?: string;
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  };
  const frames = (stdout: string) =>
    stdout
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Frame);

  it("serves a client that opens without initialize, and writes nothing else to stdout", async () => {
    const proc = await spawnEntry("src/index.ts", { SAP_CPI_URL: stub.url, LOG_LEVEL: "debug" });
    try {
      const send = (message: unknown) => proc.child.stdin?.write(`${JSON.stringify(message)}\n`);
      const response = (id: number) => waitFor(() => frames(proc.stdout()).find((m) => m.id === id));

      send({ jsonrpc: "2.0", id: 1, method: "server/discover", params: { _meta: meta } });
      const discover = await response(1);
      expect(discover.result?.["supportedVersions"]).toEqual(["2026-07-28"]);

      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } });
      expect(((await response(2)).result?.["tools"] as unknown[]).length).toBe(19);

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages" }, _meta: meta },
      });
      expect(JSON.stringify((await response(3)).result)).toContain("PKG_FROM_STUB");

      // stdout carries the three responses and nothing else: no log notification, no SDK diagnostics.
      const all = frames(proc.stdout());
      expect(all.map((m) => m.jsonrpc)).toEqual(["2.0", "2.0", "2.0"]);
      expect(all.map((m) => m.id).sort()).toEqual([1, 2, 3]);

      proc.child.stdin?.end();
      expect(await Promise.race([proc.exited, new Promise((r) => setTimeout(() => r("running"), 5_000))])).toBe(0);
      const records = expectJsonLines(proc.stderr());
      expect(records.filter((r) => r["event"] === "server.started")).toHaveLength(1);
      expect(records.filter((r) => r["event"] === "server.connected")).toHaveLength(1);
      expect(records.some((r) => r["event"] === "tool.call" && r["toolName"] === "sap_cpi_query_entities")).toBe(true);
    } finally {
      await proc.stop();
    }
  });

  it("refuses a client of an earlier revision with MCP_LEGACY_PROTOCOL=reject", async () => {
    const proc = await spawnEntry("src/index.ts", { SAP_CPI_URL: stub.url, MCP_LEGACY_PROTOCOL: "reject" });
    try {
      const send = (message: unknown) => proc.child.stdin?.write(`${JSON.stringify(message)}\n`);
      const response = (id: number) => waitFor(() => frames(proc.stdout()).find((m) => m.id === id));
      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old", version: "1" } },
      });
      const refused = await response(1);
      expect(refused.result).toBeUndefined();
      expect(JSON.stringify(refused.error?.data)).toContain("2026-07-28");

      // The connection stays open for a client of the served revision.
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: { _meta: meta } });
      expect(((await response(2)).result?.["tools"] as unknown[]).length).toBe(19);
    } finally {
      await proc.stop();
    }
  });
});

describe("STDIO transport and .env loading (subprocess)", () => {
  it("loads the .env file without writing to stdout", async () => {
    // Up to 2.0.1, dotenv printed debug output and its "injecting env" message with console.log,
    // i.e. on stdout; DOTENV_CONFIG_DEBUG / DOTENV_CONFIG_QUIET must never corrupt the stream.
    const dir = mkdtempSync(path.join(tmpdir(), "sap-mcp-env-"));
    const envFile = path.join(dir, "test.env");
    writeFileSync(envFile, `SAP_CPI_URL=${stub.url}\n`);
    const proc = await spawnEntry("src/index.ts", {
      DOTENV_CONFIG_PATH: envFile,
      DOTENV_CONFIG_DEBUG: "true",
      DOTENV_CONFIG_QUIET: "false",
    });
    try {
      proc.child.stdin?.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "env-test", version: "1" } },
        })}\n`,
      );
      proc.child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
      const lines = () =>
        proc
          .stdout()
          .split("\n")
          .filter((l) => l.trim());
      await waitFor(() => (lines().some((l) => l.includes('"id":2')) ? true : undefined));
      for (const line of lines()) expect(line.startsWith('{"'), line).toBe(true);
      const list = lines()
        .map((l) => JSON.parse(l) as { id?: number; result?: { tools?: unknown[] } })
        .find((m) => m.id === 2);
      // The Cloud Integration domain is configured only through the .env file.
      expect(list?.result?.tools?.length).toBe(19);
    } finally {
      await proc.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Streamable HTTP transport (subprocess)", () => {
  const audience = "https://mcp.example.test/mcp";
  let issuer: TestIssuer;

  beforeAll(async () => {
    issuer = await startTestIssuer({ audience });
  });
  afterAll(async () => {
    await issuer.close();
  });

  it("serves an authenticated initialize and a tool call against the stub", async () => {
    const proc = await spawnEntry("src/streamable-http.ts", {
      SAP_CPI_URL: stub.url,
      MCP_AUTH_ISSUER: issuer.issuer,
      MCP_AUTH_AUDIENCE: audience,
    });
    try {
      expect(await proc.waitForStderr(/server\.listening/)).toBe(true);
      const token = await issuer.sign({ scope: "sap.read" });
      const client = new Client({ name: "http-smoke", version: "1" });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${proc.baseUrl}/mcp`), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      const result = await client.callTool({
        name: "sap_cpi_query_entities",
        arguments: { entity: "IntegrationPackages" },
      });
      expect(JSON.stringify(result.content)).toContain("PKG_FROM_STUB");
      await client.close();
    } finally {
      await proc.stop();
    }
    expectJsonLines(proc.stderr());
  });
});

describe("Streamable HTTP logging (subprocess)", () => {
  // Windows has no signals: kill() ends the child without running its shutdown handler. The
  // shutdown record is checked where signals exist, the rest of the output on every platform.
  const signals = process.platform !== "win32";

  /** Starts the server, stops it once it listens, and checks what it wrote. */
  async function startAndStop(): Promise<Array<Record<string, unknown>>> {
    const proc = await spawnEntry("src/streamable-http.ts", { MCP_ALLOW_UNAUTHENTICATED: "true" });
    try {
      expect(await proc.waitForStderr(/server\.listening/)).toBe(true);
    } finally {
      await proc.stop();
    }
    expect(proc.stdout()).toBe("");
    const records = expectJsonLines(proc.stderr());
    expect(
      records.some((r) => r["level"] === "warn" && String(r["message"]).includes("MCP_ALLOW_UNAUTHENTICATED")),
    ).toBe(true);
    return records;
  }

  it.runIf(signals)("writes only JSON lines to stderr, including warnings and shutdown", async () => {
    const records = await startAndStop();
    expect(records.some((r) => r["event"] === "server.shutdown")).toBe(true);
  });

  it.runIf(!signals)("writes only JSON lines to stderr, including warnings", async () => {
    await startAndStop();
  });
});
