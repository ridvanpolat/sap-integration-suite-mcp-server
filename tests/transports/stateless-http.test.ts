/**
 * tests/transports/stateless-http.test.ts
 *
 * Stateless mode (MCP_STATELESS=true, docs/adr/0004): requests carry no session, so two replicas
 * that share nothing serve one client. GET and DELETE answer 405, draining refuses new requests,
 * authentication and scopes apply to every request, and each request's server is closed when its
 * response ends.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createStreamableHttpApp, type StreamableHttpApp } from "../../src/transports/http/streamable-app.js";
import { parseHttpConfig } from "../../src/config/http.js";
import { createServer } from "../../src/app.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { createRuntime } from "../../src/runtime.js";
import type { Readiness } from "../../src/transports/metrics-server.js";
import { createFetchRecorder } from "../characterization/harness.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";

const AUDIENCE = "https://mcp.example.test/mcp";
const CPI = "https://cpi.example.test";

interface Replica {
  created: StreamableHttpApp;
  server: Server;
  url: string;
  recorder: ReturnType<typeof createFetchRecorder>;
  servers: McpServer[];
}

interface JsonRpcMessage {
  id?: number;
  result?: { serverInfo?: { name: string }; tools?: unknown[]; isError?: boolean; content?: unknown };
  error?: { code: number; message: string };
}

const rpc = (id: number, method: string, params: Record<string, unknown> = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });
const INITIALIZE = rpc(1, "initialize", {
  protocolVersion: "2025-11-25",
  capabilities: {},
  clientInfo: { name: "stateless-test", version: "1" },
});
const getPackage = (id: number) =>
  rpc(id, "tools/call", { name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "P1" } });

/** Reads the JSON-RPC response from a JSON or event-stream body. */
async function messageOf(res: Response): Promise<JsonRpcMessage> {
  const text = await res.text();
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return JSON.parse(text) as JsonRpcMessage;
  const messages = text
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as JsonRpcMessage);
  return messages.find((m) => m.id !== undefined) ?? {};
}

describe("stateless Streamable HTTP (MCP_STATELESS=true)", () => {
  let issuer: TestIssuer;
  let readiness: Readiness = "ready";
  const replicas: Replica[] = [];

  async function startReplica(): Promise<Replica> {
    const http = parseHttpConfig(
      { MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: AUDIENCE, MCP_STATELESS: "true" },
      0,
    );
    // Each replica has its own runtime, as separate processes would; SAP is stubbed per replica.
    const recorder = createFetchRecorder();
    const runtime = createRuntime(parseEnvConfig({ SAP_CPI_URL: CPI }), { fetch: recorder.fetchImpl });
    const servers: McpServer[] = [];
    const created = createStreamableHttpApp({
      http,
      readiness: () => readiness,
      createSessionServer: async (session) => {
        const server = await createServer({
          runtime,
          enforceScopes: session.authenticated,
          scopes: session.scopes,
          sessionId: session.sessionId,
        });
        servers.push(server);
        return server;
      },
    });
    const server = await new Promise<Server>((resolve) => {
      const s = created.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    return { created, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, recorder, servers };
  }

  const post = async (replica: Replica, body: string, token?: string, headers: Record<string, string> = {}) =>
    fetch(`${replica.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body,
    });

  beforeAll(async () => {
    issuer = await startTestIssuer({ audience: AUDIENCE });
    replicas.push(await startReplica(), await startReplica());
  });

  afterAll(async () => {
    for (const replica of replicas) {
      await replica.created.close();
      await new Promise<void>((resolve) => replica.server.close(() => resolve()));
    }
    await issuer.close();
  });

  it("lets any replica answer any request of a client, without a session id", async () => {
    const [a, b] = replicas as [Replica, Replica];
    const token = await issuer.sign({ sub: "alice", scope: "sap.read" });

    const init = await post(a, INITIALIZE, token);
    expect(init.status).toBe(200);
    expect(init.headers.get("mcp-session-id")).toBeNull();
    expect((await messageOf(init)).result?.serverInfo?.name).toBe("sap-integration-suite");

    // Replica b never saw the initialization.
    const list = await messageOf(await post(b, rpc(2, "tools/list"), token));
    expect(list.result?.tools?.length).toBeGreaterThan(0);

    for (const replica of [a, b]) {
      replica.recorder.calls.length = 0;
      const call = await messageOf(await post(replica, getPackage(3), token));
      expect(call.result?.isError).toBe(false);
      expect(replica.recorder.calls.filter((c) => c.kind === "api").map((c) => c.url)).toEqual([
        `${CPI}/api/v1/IntegrationPackages('P1')`,
      ]);
    }
  });

  it("answers a message whose params are null, which MCP doesn't have", async () => {
    const [a] = replicas as [Replica];
    const token = await issuer.sign({ sub: "alice", scope: "sap.read" });
    const answer = await post(a, JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: null }), token);
    expect(answer.status).toBe(400);
  });

  it("works with the SDK client, which has no session to keep", async () => {
    const [a] = replicas as [Replica];
    const transport = new StreamableHTTPClientTransport(new URL(`${a.url}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${await issuer.sign({ sub: "bob", scope: "sap.read" })}` } },
    });
    const client = new Client({ name: "stateless-sdk-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      expect(transport.sessionId).toBeUndefined();
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);
      const result = await client.callTool({
        name: "sap_cpi_manage_package",
        arguments: { action: "get", packageId: "P1" },
      });
      expect(result.isError).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("closes the server of every request when its response ends", async () => {
    const [a] = replicas as [Replica];
    await messageOf(await post(a, rpc(4, "tools/list"), await issuer.sign({ sub: "carol" })));
    expect(a.servers.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(a.servers.filter((s) => s.isConnected())).toEqual([]));
  });

  it("gives every request its own correlation reference", async () => {
    const [a] = replicas as [Replica];
    const token = await issuer.sign({ sub: "dave", scope: "sap.read" });
    a.recorder.calls.length = 0;
    await messageOf(await post(a, getPackage(7), token));
    await messageOf(await post(a, getPackage(7), token));
    const ids = a.recorder.calls.filter((c) => c.kind === "api").map((c) => c.correlationId);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{16}\.7$/);
    expect(ids[0]).not.toBe(ids[1]);
  });

  it("ignores a session id sent by a client", async () => {
    const [a] = replicas as [Replica];
    const res = await post(a, rpc(5, "tools/list"), await issuer.sign({ sub: "erin" }), {
      "mcp-session-id": "made-up",
    });
    expect(res.status).toBe(200);
    expect((await messageOf(res)).result?.tools?.length).toBeGreaterThan(0);
  });

  it.each(["GET", "DELETE"])("answers %s with 405, as there is no session", async (method) => {
    const [a] = replicas as [Replica];
    const res = await fetch(`${a.url}/mcp`, {
      method,
      headers: { authorization: `Bearer ${await issuer.sign({ sub: "frank" })}`, accept: "text/event-stream" },
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });

  it("still requires a bearer token, and the scope of each call", async () => {
    const [a] = replicas as [Replica];
    expect((await post(a, rpc(6, "tools/list"))).status).toBe(401);

    a.recorder.calls.length = 0;
    const call = await messageOf(
      await post(
        a,
        rpc(8, "tools/call", { name: "sap_cpi_manage_package", arguments: { action: "delete", packageId: "P1" } }),
        await issuer.sign({ sub: "reader", scope: "sap.read" }),
      ),
    );
    expect(call.result?.isError).toBe(true);
    expect(JSON.stringify(call.result?.content)).toContain("INSUFFICIENT_SCOPE");
    expect(a.recorder.calls).toHaveLength(0);
  });

  it("cancels the SAP request when the client disconnects", async () => {
    // A replica whose SAP never answers: the request ends only through cancellation.
    let started = false;
    let aborted = false;
    const hangingFetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        started = true;
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(init.signal?.reason as Error);
        });
      });
    const runtime = createRuntime(parseEnvConfig({ SAP_CPI_URL: CPI }), { fetch: hangingFetch });
    const created = createStreamableHttpApp({
      http: parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true", MCP_STATELESS: "true" }, 0),
      createSessionServer: (session) => createServer({ runtime, sessionId: session.sessionId }),
    });
    const server = await new Promise<Server>((resolve) => {
      const s = created.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const client = new AbortController();
    try {
      const pending = fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: getPackage(10),
        signal: client.signal,
      }).then((res) => res.text());
      await vi.waitFor(() => expect(started).toBe(true));
      client.abort();
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(aborted).toBe(true));
    } finally {
      await created.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("refuses new requests while draining, so the load balancer retries elsewhere", async () => {
    const [a] = replicas as [Replica];
    readiness = "draining";
    try {
      const res = await post(a, rpc(9, "tools/list"), await issuer.sign({ sub: "grace" }));
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
    } finally {
      readiness = "ready";
    }
  });
});
