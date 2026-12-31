/**
 * tests/integration/agent-audit.test.ts
 *
 * Audit records (ADR 0017) of a server that runs as an operator runs it: as a child process, with a file
 * or stderr as the output, and the stub of SAP on 127.0.0.1.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { recordsIn } from "../support/audit-records.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";
import { connectClient, spawnEntry, type SpawnedEntry } from "../support/spawn-entry.js";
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
const OPEN = { MCP_ALLOW_UNAUTHENTICATED: "true" };
const signIn = (more: Record<string, string>) =>
  spawnEntry(env({ MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: AUDIENCE, LOG_LEVEL: "error", ...more }));
/** The change has arrived at SAP, which doesn't answer yet. */
const changeAtSap = () =>
  vi.waitFor(() => expect(stub.requests.some(({ method }) => method === "DELETE")).toBe(true), { timeout: 15_000 });
const typesOf = (text: string) => recordsIn(text).map(({ type }) => type);

/** A preload with a thread, as one for tracing can have: Node itself then listens for errors of stderr, up to the first. */
const PRELOAD = `
  import { isMainThread, Worker } from "node:worker_threads";
  if (isMainThread) new Worker("setInterval(() => {}, 60_000)", { eval: true }).unref();`;
const WITH_THREAD = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(PRELOAD)}` };

describe("a file of records", () => {
  it("holds the whole story of a process, and nothing else has it", async () => {
    proc = await spawnEntry(env({ ...OPEN, MCP_AUDIT_OUTPUT: file, LOG_LEVEL: "error" }));
    const client = await connectClient(proc);
    expect((await client.callTool(UNDEPLOY)).isError).toBeFalsy();
    await client.close();
    await proc.stop();

    const records = recordsIn(readFileSync(file, "utf8"));
    expect(records.map(({ type, seq }) => [type, seq])).toEqual([
      ["server_started", 1],
      ["change_requested", 2],
      ["change_completed", 3],
      ...(signals ? [["server_stopped", 4]] : []),
    ]);
    expect(records[0]?.["settings"]).toMatchObject({
      transport: "streamable-http",
      authentication: "none",
      services: [{ service: "cloud-integration", host: new URL(stub.url).host }],
    });
    expect(records[1]).toMatchObject({ actor: { authenticated: false }, source: { customer: "acme" } });
    expect(proc.stdout() + proc.stderr()).not.toContain("agent-audit/v1");
  });

  it.each(["PORT", "MCP_METRICS_PORT"])("has an end when another program has the port of %s", async (setting) => {
    const { port } = new URL(stub.url);
    proc = await spawnEntry(env({ ...OPEN, MCP_AUDIT_OUTPUT: file, [setting]: port }));
    expect(await proc.exited).toBe(1);
    expect(typesOf(readFileSync(file, "utf8"))).toEqual(["server_started", "server_stopped"]);
  });

  it("still has the change when the process dies in the middle of it", async () => {
    stub.route("DELETE", ARTIFACT, { kind: "slowHeaders", delayMs: 60_000 });
    proc = await spawnEntry(env({ ...OPEN, MCP_AUDIT_OUTPUT: file }));
    const client = await connectClient(proc);
    const change = client.callTool(UNDEPLOY).catch(() => undefined);
    await changeAtSap();
    proc.child.kill("SIGKILL");
    await proc.exited;
    expect(typesOf(readFileSync(file, "utf8"))).toEqual(["server_started", "change_requested"]);
    await client.close().catch(() => undefined);
    await change;
  }, 40_000);

  it.runIf(signals)(
    "still has how the change ended when the server is stopped in the middle of it",
    async () => {
      stub.route("DELETE", ARTIFACT, { kind: "slowHeaders", delayMs: 60_000 });
      proc = await spawnEntry(env({ ...OPEN, MCP_AUDIT_OUTPUT: file, MCP_SHUTDOWN_GRACE_MS: "2000", ...WITH_THREAD }));
      const client = await connectClient(proc);
      const change = client.callTool(UNDEPLOY).catch(() => undefined);
      await changeAtSap();
      proc.child.kill("SIGTERM");
      expect(await proc.exited).toBe(0);
      const records = recordsIn(readFileSync(file, "utf8"));
      expect(records.map(({ type, outcome }) => [type, outcome])).toEqual([
        ["server_started", undefined],
        ["change_requested", undefined],
        ["change_completed", "unknown"],
        ["server_stopped", undefined],
      ]);
      await client.close().catch(() => undefined);
      await change;
    },
    40_000,
  );

  it("that can't be opened stops the start, and nobody is served", async () => {
    mkdirSync(file);
    proc = await signIn({ MCP_AUDIT_OUTPUT: file });
    expect(await proc.exited).toBe(1);
    expect(proc.stderr()).toMatch(/"event":"server\.fatal".*MCP_AUDIT_OUTPUT: .* is not a regular file/);
    expect(proc.stderr()).not.toContain("server.listening");
    expect(proc.stdout()).toBe("");
  });

  it("needs the name of a customer and of a tenant, and the server says so at the start", async () => {
    proc = await spawnEntry({ ...OPEN, SAP_EM_URL: stub.url, MCP_AUDIT_OUTPUT: file });
    expect(await proc.exited).toBe(1);
    expect(proc.stderr()).toContain("MCP_AUDIT_OUTPUT needs MCP_CUSTOMER as well");
    expect(proc.stderr()).toContain("MCP_AUDIT_OUTPUT needs MCP_TENANT as well");
    expect(existsSync(file)).toBe(false);
  });
});

describe("a server", () => {
  it("writes to stderr, whatever the log level, and names the caller and the person behind it", async () => {
    proc = await signIn({ MCP_AUDIT_OUTPUT: "stderr" });
    const token = await issuer.sign({
      sub: "person-1",
      client_id: "agent-1",
      scope: "sap.destructive",
      act: { sub: "agent-1" },
    });
    const client = await connectClient(proc, token);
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

  // Windows has no way to notice that nobody reads a pipe any more (docs/operations.md).
  it.runIf(signals)("finishes its calls and its records before it ends because nobody reads its log", async () => {
    proc = await signIn({ MCP_AUDIT_OUTPUT: file, LOG_LEVEL: "info", ...WITH_THREAD });
    const client = await connectClient(proc, await issuer.sign({ scope: "sap.destructive" }));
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
    proc = await signIn({ MCP_AUDIT_OUTPUT: "stderr", MCP_METRICS_PORT: "0", ...WITH_THREAD });
    const client = await connectClient(proc, await issuer.sign({ scope: "sap.destructive" }));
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
