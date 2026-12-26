/**
 * tests/integration/agent-audit.test.ts
 *
 * Audit records (ADR 0017) of servers that run as an operator runs them: the entry points as child
 * processes, a file or stderr as the output, and the stub of SAP on 127.0.0.1.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { recordsIn } from "../support/audit-records.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";
import { spawnEntry, type SpawnedEntry } from "../support/spawn-entry.js";
import { startStubSap, type StubSap } from "../support/stub-sap.js";

// Windows has no signals: kill() ends the child without running its shutdown handler.
const signals = process.platform !== "win32";
const AUDIENCE = "https://mcp.example.test/mcp";
const ARTIFACT = "/api/v1/IntegrationRuntimeArtifacts('acme_orders')";
const UNDEPLOY = {
  name: "sap_cpi_manage_runtime_artifact",
  arguments: { action: "undeploy", artifactId: "acme_orders" },
};

let stub: StubSap;
let issuer: TestIssuer;
let folder: string;
let file: string;
let proc: SpawnedEntry | undefined;

beforeAll(async () => {
  [stub, issuer] = await Promise.all([startStubSap(), startTestIssuer({ audience: AUDIENCE })]);
});
afterAll(async () => {
  await Promise.all([stub.close(), issuer.close()]);
});
beforeEach(() => {
  stub.reset();
  folder = mkdtempSync(join(tmpdir(), "agent-audit-"));
  file = join(folder, "audit.ndjson");
});
afterEach(async () => {
  await proc?.stop();
  proc = undefined;
  rmSync(folder, { recursive: true, force: true });
});

const env = (more: Record<string, string>) => ({
  SAP_CPI_URL: stub.url,
  MCP_CUSTOMER: "acme",
  MCP_TENANT: "acme-test",
  ...more,
});
const typesOf = (text: string) => recordsIn(text).map(({ type }) => type);

/** A preload with a thread, as one for tracing can have: Node itself then listens for errors of stderr, up to the first. */
const PRELOAD = `
  import { isMainThread, Worker } from "node:worker_threads";
  if (isMainThread) new Worker("setInterval(() => {}, 60_000)", { eval: true }).unref();`;
const WITH_THREAD = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(PRELOAD)}` };

/** Opens the connection of a STDIO client, and gives a function that sends requests. */
async function initialize({ child, stdout }: SpawnedEntry) {
  const answer = (id: number) =>
    vi.waitFor(
      () => {
        const message = stdout()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as { id?: number; result?: unknown })
          .find((candidate) => candidate.id === id);
        if (!message) throw new Error(`no answer to ${id}`);
        return message.result as Record<string, unknown>;
      },
      { timeout: 15_000 },
    );
  let id = 0;
  const send = (message: object) => child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  const request = (method: string, params: object) => {
    send({ id: ++id, method, params });
    return answer(id);
  };
  const clientInfo = { name: "audit-test", version: "1" };
  await request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo });
  send({ method: "notifications/initialized" });
  return request;
}

async function httpClient({ baseUrl }: SpawnedEntry, token: string): Promise<Client> {
  const client = new Client({ name: "audit-test", version: "1" });
  const requestInit = { headers: { Authorization: `Bearer ${token}` } };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit }));
  return client;
}

describe("STDIO", () => {
  it("holds the whole story of a process, and stdout stays free of it", async () => {
    proc = await spawnEntry("src/index.ts", env({ MCP_AUDIT_OUTPUT: file, LOG_LEVEL: "error" }));
    const request = await initialize(proc);
    expect(await request("tools/call", UNDEPLOY)).not.toHaveProperty("isError", true);
    proc.child.stdin?.end();
    expect(await proc.exited).toBe(0);

    const records = recordsIn(readFileSync(file, "utf8"));
    expect(records.map(({ type, seq }) => [type, seq])).toEqual([
      ["server_started", 1],
      ["change_requested", 2],
      ["change_completed", 3],
      ["server_stopped", 4],
    ]);
    expect(records[0]?.["settings"]).toMatchObject({
      transport: "stdio",
      authentication: "none",
      services: [{ service: "cloud-integration", host: new URL(stub.url).host }],
    });
    expect(records[1]).toMatchObject({ actor: { authenticated: false }, source: { customer: "acme" } });
    expect(proc.stdout() + proc.stderr()).not.toContain("agent-audit/v1");
  });

  it("still has the change when the process dies in the middle of it", async () => {
    stub.route("DELETE", ARTIFACT, { kind: "slowHeaders", delayMs: 60_000 });
    proc = await spawnEntry("src/index.ts", env({ MCP_AUDIT_OUTPUT: file }));
    const request = await initialize(proc);
    const change = request("tools/call", UNDEPLOY).catch(() => undefined);
    await vi.waitFor(() => expect(stub.requests.some(({ method }) => method === "DELETE")).toBe(true), {
      timeout: 15_000,
    });
    proc.child.kill("SIGKILL");
    await proc.exited;
    expect(typesOf(readFileSync(file, "utf8"))).toEqual(["server_started", "change_requested"]);
    await change;
  }, 40_000);

  // Windows has no way to notice that nobody reads a pipe any more (docs/operations.md).
  it.runIf(signals)(
    "still has how the change ended when the client is gone",
    async () => {
      stub.route("DELETE", ARTIFACT, { kind: "slowHeaders", delayMs: 60_000 });
      proc = await spawnEntry("src/index.ts", env({ MCP_AUDIT_OUTPUT: file, ...WITH_THREAD }));
      const request = await initialize(proc);
      const change = request("tools/call", UNDEPLOY).catch(() => undefined);
      await vi.waitFor(() => expect(stub.requests.some(({ method }) => method === "DELETE")).toBe(true), {
        timeout: 15_000,
      });
      for (const pipe of [proc.child.stdin, proc.child.stdout, proc.child.stderr]) pipe?.destroy();
      await proc.exited;
      const records = recordsIn(readFileSync(file, "utf8"));
      expect(records.map(({ type, outcome }) => [type, outcome])).toEqual([
        ["server_started", undefined],
        ["change_requested", undefined],
        ["change_completed", "unknown"],
        ["server_stopped", undefined],
      ]);
      await change;
    },
    40_000,
  );

  it.runIf(signals)("goes on without its stderr if the records go there, and refuses changes", async () => {
    proc = await spawnEntry("src/index.ts", env({ MCP_AUDIT_OUTPUT: "stderr", ...WITH_THREAD }));
    const request = await initialize(proc);
    proc.child.stderr?.destroy();
    const change = await request("tools/call", UNDEPLOY);
    expect(change).toMatchObject({ isError: true, structuredContent: { error_code: "AUDIT_UNAVAILABLE" } });
    const query = { name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages" } };
    expect(await request("tools/call", query)).not.toHaveProperty("isError", true);
  });

  it("doesn't start when the file can't be opened, and serves nobody", async () => {
    mkdirSync(file);
    proc = await spawnEntry("src/index.ts", env({ MCP_AUDIT_OUTPUT: file }));
    expect(await proc.exited).toBe(1);
    expect(proc.stderr()).toMatch(/"event":"server\.fatal".*MCP_AUDIT_OUTPUT: .* is not a regular file/);
    expect(proc.stdout()).toBe("");
  });
});

describe("HTTP", () => {
  const http = (more: Record<string, string>) =>
    spawnEntry(
      "src/streamable-http.ts",
      env({ MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: AUDIENCE, LOG_LEVEL: "error", ...more }),
    );
  /** The log is off, so the first record is the sign that the server is about to listen. */
  const listening = async (entry: SpawnedEntry) => {
    await vi.waitFor(async () => expect((await fetch(`${entry.baseUrl}/livez`)).status).toBe(200), {
      timeout: 15_000,
      interval: 50,
    });
  };

  it("writes to stderr, whatever the log level, and names the caller and the person behind it", async () => {
    proc = await http({ MCP_AUDIT_OUTPUT: "stderr" });
    await listening(proc);
    const token = await issuer.sign({
      sub: "person-1",
      client_id: "agent-1",
      scope: "sap.destructive",
      act: { sub: "agent-1" },
    });
    const client = await httpClient(proc, token);
    await client.callTool({ name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages" } });
    await client.callTool(UNDEPLOY);
    await client.close();
    await proc.stop();

    const records = recordsIn(proc.stderr());
    const expected = ["server_started", "tool_call", "change_requested", "change_completed"];
    expect(records.map(({ type }) => type)).toEqual(signals ? [...expected, "server_stopped"] : expected);
    expect(records[0]?.["settings"]).toMatchObject({
      transport: "streamable-http",
      authentication: "bearer",
      issuer: issuer.issuer,
    });
    for (const record of records.slice(1, 4)) {
      expect(record["actor"]).toEqual({
        authenticated: true,
        client_id: "agent-1",
        subject: "person-1",
        acted_for: "person-1",
      });
    }
    // Log lines and records share stderr, and only records have a schema.
    expect(proc.stderr()).not.toContain(token);
    for (const line of proc.stderr().split("\n").filter(Boolean)) {
      expect(["agent-audit/v1", undefined]).toContain((JSON.parse(line) as { schema?: string }).schema);
    }
  });

  it("isn't listening when it can't write its records", async () => {
    mkdirSync(file);
    proc = await http({ MCP_AUDIT_OUTPUT: file });
    expect(await proc.exited).toBe(1);
    expect(proc.stderr()).toContain("The audit records can't be written to MCP_AUDIT_OUTPUT");
    expect(proc.stderr()).not.toContain("server.listening");
  });

  // Windows has no way to notice that nobody reads a pipe any more (docs/operations.md).
  it.runIf(signals)("finishes its calls and its records before it ends because nobody reads its log", async () => {
    proc = await http({ MCP_AUDIT_OUTPUT: file, LOG_LEVEL: "info", ...WITH_THREAD });
    await listening(proc);
    const client = await httpClient(proc, await issuer.sign({ scope: "sap.destructive" }));
    proc.child.stderr?.destroy();
    expect((await client.callTool(UNDEPLOY)).isError).toBeFalsy();
    expect(await proc.exited).toBe(1);
    expect(typesOf(readFileSync(file, "utf8"))).toEqual([
      "server_started",
      "change_requested",
      "change_completed",
      "server_stopped",
    ]);
    await client.close().catch(() => undefined);
  });

  it.runIf(signals)("refuses changes and goes on reading once nobody reads its stderr", async () => {
    proc = await http({ MCP_AUDIT_OUTPUT: "stderr", MCP_METRICS_PORT: "0" });
    await listening(proc);
    const client = await httpClient(proc, await issuer.sign({ scope: "sap.destructive" }));
    proc.child.stderr?.destroy();
    const change = await client.callTool(UNDEPLOY);
    expect(change).toMatchObject({ isError: true, structuredContent: { error_code: "AUDIT_UNAVAILABLE" } });
    expect(stub.requests.filter(({ method }) => method === "DELETE")).toEqual([]);
    const read = await client.callTool({
      name: "sap_cpi_query_entities",
      arguments: { entity: "IntegrationPackages" },
    });
    expect(read.isError).toBeFalsy();
    expect(await (await fetch(`${proc.baseUrl}/readyz`)).json()).toEqual({ status: "degraded" });
    await client.close();
  });
});

it("needs a customer and a tenant for its records, and says so at the start", async () => {
  proc = await spawnEntry("src/index.ts", { SAP_EM_URL: stub.url, MCP_AUDIT_OUTPUT: file });
  expect(await proc.exited).toBe(1);
  expect(proc.stderr()).toContain("MCP_AUDIT_OUTPUT needs MCP_CUSTOMER as well");
  expect(proc.stderr()).toContain("MCP_AUDIT_OUTPUT needs MCP_TENANT as well");
  expect(existsSync(file)).toBe(false);
});
