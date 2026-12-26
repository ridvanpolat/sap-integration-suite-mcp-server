/**
 * tests/integration/approvals.test.ts
 *
 * ADR 0021 as an operator runs it: the entry points as child processes, a stub of SAP and an issuer of
 * tokens and approvals on 127.0.0.1.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { recordsIn } from "../support/audit-records.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";
import { spawnEntry, type SpawnedEntry } from "../support/spawn-entry.js";
import { startStubSap, type StubSap } from "../support/stub-sap.js";

const SERVER = "https://mcp.example.test/mcp";
const PACKAGE = "/api/v1/IntegrationPackages('acme')";
const CHANGE = { name: "sap_cpi_manage_package", arguments: { action: "delete", packageId: "acme" } };

let stub: StubSap;
let issuer: TestIssuer;
let proc: SpawnedEntry | undefined;

beforeAll(async () => {
  [stub, issuer] = await Promise.all([startStubSap(), startTestIssuer({ audience: SERVER })]);
});
afterAll(async () => {
  await Promise.all([stub.close(), issuer.close()]);
});
beforeEach(() => {
  stub.reset();
  stub.route("GET", PACKAGE, { kind: "json", body: { d: { Id: "acme", Version: "1.0.0" } } });
});
afterEach(async () => {
  await proc?.stop();
  proc = undefined;
});

const env = (more: Record<string, string>) => ({
  SAP_CPI_URL: stub.url,
  MCP_CUSTOMER: "acme",
  MCP_TENANT: "acme-test",
  MCP_AUDIT_OUTPUT: "stderr",
  ...more,
});
const deletions = () => stub.requests.filter(({ method }) => method === "DELETE");
const textOf = (result: unknown) => (result as { content: Array<{ text: string }> }).content[0]?.text;

describe("HTTP with grant", () => {
  const http = async () => {
    proc = await spawnEntry(
      "src/streamable-http.ts",
      env({
        MCP_AUTH_ISSUER: issuer.issuer,
        MCP_AUTH_AUDIENCE: SERVER,
        MCP_AUTH_CLOCK_TOLERANCE_SECONDS: "0",
        MCP_APPROVAL: "grant",
        MCP_APPROVAL_ISSUER: issuer.issuer,
      }),
    );
    expect(await proc.waitForStderr(/"event":"server.listening"/)).toBe(true);
    const token = await issuer.sign({ sub: "agent-object", client_id: "acme-agent", scope: "sap.destructive" });
    const client = new Client({ name: "approval-test", version: "1" });
    const requestInit = { headers: { Authorization: `Bearer ${token}` } };
    await client.connect(new StreamableHTTPClientTransport(new URL(`${proc.baseUrl}/mcp`), { requestInit }));
    return client;
  };

  it("runs a change that a person approved, once, and knows nothing after a restart", async () => {
    let client = await http();
    expect(proc!.stderr()).toMatch(/"event":"server.startup_warning".*Run one replica/);
    const plan = await client.callTool({
      name: "sap_plan_change",
      arguments: { tool: CHANGE.name, arguments: CHANGE.arguments },
    });
    const { digest } = (plan.structuredContent as { item: { digest: string } }).item;
    const refused = await client.callTool(CHANGE);
    expect(textOf(refused)).toMatch(/^\[APPROVAL_REQUIRED\]/);

    // A second that began after the start.
    await new Promise((resolve) => setTimeout(resolve, 1000 - (Date.now() % 1000) + 5));
    const iat = Math.floor(Date.now() / 1000);
    const approval = (claims: object) =>
      issuer.signClaims(
        {
          iss: issuer.issuer,
          aud: SERVER,
          client_id: "acme-agent",
          jti: "one",
          iat,
          exp: iat + 600,
          digest,
          ...claims,
        },
        { typ: "change-approval+jwt" },
      );
    const apply = (token: string) => client.callTool({ ...CHANGE, _meta: { "io.github.ridvanpolat/approval": token } });

    // The application that signed in can't approve, whichever of its names it uses.
    for (const sub of ["acme-agent", "agent-object"]) {
      expect(textOf(await apply(await approval({ sub })))).toContain("A person has to approve");
    }
    expect(deletions()).toEqual([]);

    const ann = await approval({ sub: "ann" });
    expect((await apply(ann)).isError).not.toBe(true);
    expect(deletions()).toHaveLength(1);
    expect(textOf(await apply(ann))).toContain("used already");
    await client.close();
    const records = recordsIn(proc!.stderr());
    expect(records[0]?.["settings"]).toMatchObject({ approval: "grant", approval_issuer: issuer.issuer });
    expect(records.find(({ type }) => type === "change_completed")).toMatchObject({
      outcome: "success",
      approval: { mode: "grant", id: "one", approver: "ann", digest },
    });

    await proc!.stop();
    client = await http();
    expect(textOf(await apply(ann))).toContain("issued before this server started");
    expect(deletions()).toHaveLength(1);
    await client.close();
  }, 60_000);
});

it("HTTP with confirm asks over the session of a client of an earlier revision", async () => {
  proc = await spawnEntry(
    "src/streamable-http.ts",
    env({
      MCP_AUTH_ISSUER: issuer.issuer,
      MCP_AUTH_AUDIENCE: SERVER,
      MCP_APPROVAL: "confirm",
      MCP_STATE_KEY: "k".repeat(32),
    }),
  );
  expect(await proc.waitForStderr(/"event":"server.listening"/)).toBe(true);
  const token = await issuer.sign({ sub: "ann", client_id: "desk", scope: "sap.destructive" });
  const client = new Client({ name: "approval-test", version: "1" }, { capabilities: { elicitation: {} } });
  const answers = ["decline", "accept"] as const;
  let asked = 0;
  client.setRequestHandler("elicitation/create", () => ({ action: answers[asked++]!, content: {} }));
  const requestInit = { headers: { Authorization: `Bearer ${token}` } };
  await client.connect(new StreamableHTTPClientTransport(new URL(`${proc.baseUrl}/mcp`), { requestInit }));
  expect(textOf(await client.callTool(CHANGE))).toMatch(/^\[APPROVAL_DECLINED\]/);
  expect(deletions()).toEqual([]);
  expect((await client.callTool(CHANGE)).isError).not.toBe(true);
  expect(deletions()).toHaveLength(1);
  await client.close();
}, 40_000);

describe("STDIO", () => {
  it("asks the user of a client that can show questions", async () => {
    proc = await spawnEntry("src/index.ts", env({ MCP_APPROVAL: "confirm" }));
    const { child, stdout } = proc;
    const send = (message: object) => child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    const received = (find: (message: Record<string, unknown>) => boolean) =>
      vi.waitFor(
        () => {
          const lines = stdout().split("\n").filter(Boolean);
          const message = lines.map((line) => JSON.parse(line) as Record<string, unknown>).find(find);
          if (!message) throw new Error("not yet");
          return message;
        },
        { timeout: 15_000 },
      );
    const params = {
      protocolVersion: "2025-11-25",
      capabilities: { elicitation: {} },
      clientInfo: { name: "t", version: "1" },
    };
    send({ id: 1, method: "initialize", params });
    await received(({ id }) => id === 1);
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/call", params: CHANGE });
    const question = await received(({ method }) => method === "elicitation/create");
    expect(JSON.stringify(question["params"])).toContain("Allow this change in SAP?");
    expect(deletions()).toEqual([]);
    send({ id: question["id"], result: { action: "accept", content: {} } });
    const { result } = await received(({ id, result }) => id === 2 && result !== undefined);
    expect(textOf(result)).not.toMatch(/^\[/);
    expect(deletions()).toHaveLength(1);
  }, 40_000);

  it("doesn't start with grant, because nobody signs in there", async () => {
    proc = await spawnEntry(
      "src/index.ts",
      env({ MCP_APPROVAL: "grant", MCP_APPROVAL_ISSUER: "https://approvals.example.test" }),
    );
    expect(await proc.exited).toBe(1);
    expect(proc.stderr()).toMatch(/"event":"server\.fatal".*MCP_APPROVAL=grant needs the HTTP transport/);
    expect(proc.stdout()).toBe("");
  });
});
