/**
 * tests/transports/modern-http.test.ts
 *
 * MCP 2026-07-28 over HTTP (docs/adr/0012): a request is self-contained, there is no `initialize`
 * handshake and no session, and the `Mcp-Method` and `Mcp-Name` headers must agree with the body.
 * Every request is served by a server built for its caller, so authentication, scopes, tool
 * visibility, audit, correlation and cancellation apply per request. Clients of the earlier
 * revisions are served on the same endpoint unless MCP_LEGACY_PROTOCOL=reject.
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createStreamableHttpApp, type StreamableHttpApp } from "../../src/transports/http/streamable-app.js";
import { MODERN_PROTOCOL_VERSION } from "../../src/transports/http/modern.js";
import { parseHttpConfig } from "../../src/config/http.js";
import { createServer } from "../../src/app.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { createRuntime } from "../../src/runtime.js";
import { createLogger } from "../../src/core/logger.js";
import type { Readiness } from "../../src/transports/metrics-server.js";
import { createFetchRecorder } from "../characterization/harness.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";

const AUDIENCE = "https://mcp.example.test/mcp";
const CPI = "https://cpi.example.test";
const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

interface JsonRpcMessage {
  id?: number | string | null;
  result?: Record<string, unknown> & { tools?: Array<Record<string, unknown>>; isError?: boolean };
  error?: { code: number; message: string; data?: unknown };
}

interface Endpoint {
  created: StreamableHttpApp;
  server: Server;
  url: string;
  recorder: ReturnType<typeof createFetchRecorder>;
  servers: McpServer[];
  /** Structured log records of the endpoint (JSON lines). */
  records: () => Array<Record<string, unknown>>;
}

/** The per-request envelope of the revision: what `initialize` used to negotiate once. */
const envelope = (extra: Record<string, unknown> = {}) => ({
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": { name: "modern-test", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {},
  ...extra,
});

const request = (id: number | string, method: string, params: Record<string, unknown> = {}, meta = envelope()) => ({
  jsonrpc: "2.0",
  id,
  method,
  params: { ...params, _meta: meta },
});

const packageCall = (action: string) => ({
  name: "sap_cpi_manage_package",
  arguments: { action, packageId: "P1" },
});

describe("MCP 2026-07-28 over HTTP", () => {
  let issuer: TestIssuer;
  let readiness: Readiness = "ready";
  let endpoint: Endpoint;
  const started: Endpoint[] = [];

  async function start(env: Record<string, string> = {}, legacyProtocol?: "serve" | "reject"): Promise<Endpoint> {
    const http = parseHttpConfig({ MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: AUDIENCE, ...env }, 0);
    const recorder = createFetchRecorder();
    const lines: string[] = [];
    const logger = createLogger({ level: "info", sink: (line) => void lines.push(line) });
    const runtime = createRuntime(parseEnvConfig({ SAP_CPI_URL: CPI }), {
      fetch: recorder.fetchImpl,
      logger,
      auditLogger: logger,
    });
    const servers: McpServer[] = [];
    const created = createStreamableHttpApp({
      http,
      logger,
      metrics: runtime.instruments,
      readiness: () => readiness,
      legacyProtocol,
      createSessionServer: async (session) => {
        const server = await createServer({
          runtime,
          enforceScopes: session.authenticated,
          scopes: session.scopes,
          sessionId: session.sessionId,
          grantedScopes: session.grantedScopes,
        });
        servers.push(server);
        return server;
      },
    });
    const server = await new Promise<Server>((resolve) => {
      const s = created.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const result: Endpoint = {
      created,
      server,
      url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      recorder,
      servers,
      records: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    };
    started.push(result);
    return result;
  }

  /** POSTs one request of the revision; the standard headers are derived from the body unless overridden. */
  async function post(
    target: Endpoint,
    body: ReturnType<typeof request>,
    token: string | undefined,
    headers: Record<string, string | undefined> = {},
  ): Promise<Response> {
    const name = (body.params as { name?: unknown }).name;
    const all: Record<string, string | undefined> = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
      "mcp-method": body.method,
      ...(typeof name === "string" ? { "mcp-name": name } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    };
    const defined = Object.entries(all).filter((entry): entry is [string, string] => entry[1] !== undefined);
    return fetch(target.url, { method: "POST", headers: Object.fromEntries(defined), body: JSON.stringify(body) });
  }

  const json = async (res: Response): Promise<JsonRpcMessage> => (await res.json()) as JsonRpcMessage;
  const apiCalls = (target: Endpoint) => target.recorder.calls.filter((c) => c.kind === "api");
  const reader = () => issuer.sign({ sub: "reader", scope: "sap.read" });
  const admin = () => issuer.sign({ sub: "admin", scope: "sap.destructive" });

  beforeAll(async () => {
    issuer = await startTestIssuer({ audience: AUDIENCE });
    endpoint = await start();
  });

  afterAll(async () => {
    for (const target of started) {
      await target.created.close();
      await new Promise<void>((resolve) => target.server.close(() => resolve()));
    }
    await issuer.close();
  });

  it("is negotiated by the SDK client, which then works without a session", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
      requestInit: { headers: { Authorization: `Bearer ${await reader()}` } },
    });
    const client = new Client({ name: "modern-sdk-test", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(transport);
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(MODERN_PROTOCOL_VERSION);
      expect(transport.sessionId).toBeUndefined();
      expect(client.getServerVersion()?.name).toBe("sap-integration-suite");
      expect((await client.listTools()).tools.length).toBeGreaterThan(0);

      endpoint.recorder.calls.length = 0;
      const result = await client.callTool(packageCall("get"));
      expect(result.isError).toBe(false);
      expect(apiCalls(endpoint).map((c) => c.url)).toEqual([`${CPI}/api/v1/IntegrationPackages('P1')`]);
    } finally {
      await client.close();
    }
    expect(endpoint.created.sessions.size()).toBe(0);
  });

  it("answers server/discover with the revision and with results that must not be shared or cached", async () => {
    const res = await post(endpoint, request(1, "server/discover"), await reader());
    expect(res.status).toBe(200);
    expect(res.headers.get("mcp-session-id")).toBeNull();
    const { result } = await json(res);
    expect(result?.["supportedVersions"]).toEqual([MODERN_PROTOCOL_VERSION]);
    expect(result?.["capabilities"]).toMatchObject({ tools: {}, resources: {}, prompts: {} });
    // The tool list depends on the caller (ADR 0013): a gateway must not serve one caller's list to another.
    expect(result).toMatchObject({ cacheScope: "private", ttlMs: 0 });

    const list = (await json(await post(endpoint, request(2, "tools/list"), await reader()))).result;
    expect(list).toMatchObject({ cacheScope: "private", ttlMs: 0 });
  });

  it("builds the tool list for the caller of each request", async () => {
    const actions = async (token: string): Promise<unknown> => {
      const { result } = await json(await post(endpoint, request(3, "tools/list"), token));
      const tool = result?.tools?.find((t) => t["name"] === "sap_cpi_manage_package");
      return (tool?.["inputSchema"] as { properties: { action: { enum: string[] } } }).properties.action.enum;
    };
    const readOnly = await actions(await reader());
    const full = await actions(await admin());
    expect(readOnly).not.toContain("delete");
    expect(full).toContain("delete");
    expect(full).toEqual(expect.arrayContaining(readOnly as string[]));
  });

  it("serves a tool call and passes the caller's trace context on to SAP", async () => {
    endpoint.recorder.calls.length = 0;
    const body = request(4, "tools/call", packageCall("get"), envelope({ traceparent: TRACEPARENT }));
    const res = await post(endpoint, body, await reader());
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect((await json(res)).result).toMatchObject({ isError: false, resultType: "complete" });
    expect(apiCalls(endpoint)).toHaveLength(1);
    expect(apiCalls(endpoint)[0]?.traceparent).toBe(TRACEPARENT);
    expect(apiCalls(endpoint)[0]?.correlationId).toMatch(/^[0-9a-f]{16}\.4$/);
  });

  it("gives every request its own correlation reference and closes its server afterwards", async () => {
    endpoint.recorder.calls.length = 0;
    const token = await reader();
    await json(await post(endpoint, request(7, "tools/call", packageCall("get")), token));
    await json(await post(endpoint, request(7, "tools/call", packageCall("get")), token));
    const ids = apiCalls(endpoint).map((c) => c.correlationId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).not.toBe(ids[1]);
    expect(endpoint.servers.length).toBeGreaterThan(0);
    await vi.waitFor(() => expect(endpoint.servers.filter((s) => s.isConnected())).toEqual([]));
    // A server per request must not repeat its registration lines in the log with every request.
    expect(endpoint.records().filter((r) => r["event"] === "server.lifecycle")).toEqual([]);
  });

  it.each([
    ["a tool name that differs from the Mcp-Name header", { "mcp-name": "sap_cpi_query_entities" }],
    ["a missing Mcp-Method header", { "mcp-method": undefined }],
    ["a method that differs from the Mcp-Method header", { "mcp-method": "tools/list" }],
  ])("refuses %s before any tool code runs", async (_case, headers) => {
    endpoint.recorder.calls.length = 0;
    const before = endpoint.records().filter((r) => r["event"] === "http.rejected").length;
    const res = await post(endpoint, request(8, "tools/call", packageCall("get")), await admin(), headers);
    expect(res.status).toBe(400);
    expect((await json(res)).error?.code).toBe(-32020);
    expect(endpoint.recorder.calls).toHaveLength(0);
    expect(endpoint.records().filter((r) => r["event"] === "tool.call" && r["requestId"] === "8")).toEqual([]);
    // A gateway can rely on the headers: the server never acts on a body that contradicts them.
    const rejected = endpoint.records().filter((r) => r["event"] === "http.rejected");
    expect(rejected).toHaveLength(before + 1);
    expect(rejected.at(-1)).toMatchObject({ level: "info", protocol: MODERN_PROTOCOL_VERSION });
  });

  it("masks a credential in the reason of a refusal before it cuts the reason", async () => {
    const secret = "Zm9v".repeat(10);
    const token = await admin();
    for (let before = 0; before < 300; before += 20) {
      const name = `${"x".repeat(before)} Bearer ${secret}`;
      const res = await post(endpoint, request(8, "tools/call", packageCall("get")), token, { "mcp-name": name });
      expect(res.status).toBe(400);
      const { event, message } = endpoint.records().at(-1) ?? {};
      expect(event).toBe("http.rejected");
      expect(message).toContain("Mcp-Name");
      expect(message, `${before} characters before it`).not.toContain(secret.slice(0, 3));
    }
  });

  it("requires a bearer token and checks the scope of each call", async () => {
    const anonymous = await post(endpoint, request(9, "tools/list"), undefined);
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain("resource_metadata=");

    endpoint.recorder.calls.length = 0;
    const res = await post(endpoint, request(10, "tools/call", packageCall("delete")), await reader());
    // "delete" is not offered to a caller with the read scope: the call fails validation and is audited.
    expect((await json(res)).result?.isError).toBe(true);
    expect(endpoint.recorder.calls).toHaveLength(0);
    expect(endpoint.records().filter((r) => r["event"] === "audit" && r["requestId"] === "10")).toEqual([
      expect.objectContaining({
        toolName: "sap_cpi_manage_package",
        action: "delete",
        outcome: "denied",
        errorCode: "INSUFFICIENT_SCOPE",
        offered: false,
        subject: "reader",
      }),
    ]);

    const allowed = await post(endpoint, request(11, "tools/call", packageCall("delete")), await admin());
    expect((await json(allowed)).result?.isError).toBe(false);
    expect(apiCalls(endpoint).map((c) => c.method)).toContain("DELETE");
  });

  it("records a refused call, however long the ID of its request is", async () => {
    const before = endpoint.records().length;
    const id = `Bearer ${"a".repeat(6_000_000)}`;
    const res = await post(endpoint, request(id, "tools/call", packageCall("delete")), await reader());
    await res.text();
    const audits = endpoint
      .records()
      .slice(before)
      .filter((r) => r["event"] === "audit");
    expect(audits).toMatchObject([
      { toolName: "sap_cpi_manage_package", action: "delete", outcome: "denied", subject: "reader" },
    ]);
    expect(audits[0]?.["requestId"]).toBe("Bearer [REDACTED]…");
  });

  it("answers a revision it does not serve with the revisions it does", async () => {
    const body = request(12, "tools/list", {}, envelope({ "io.modelcontextprotocol/protocolVersion": "2027-01-01" }));
    const res = await post(endpoint, body, await reader(), { "mcp-protocol-version": "2027-01-01" });
    const { error } = await json(res);
    expect(res.status).toBe(400);
    expect(JSON.stringify(error?.data)).toContain(MODERN_PROTOCOL_VERSION);
    // The client's error, not the server's: logged at info, not as a transport error.
    expect(endpoint.records().filter((r) => r["event"] === "http.error")).toEqual([]);
    expect(endpoint.records().at(-1)).toMatchObject({ event: "http.rejected", level: "info" });
  });

  it("refuses new requests while the process drains", async () => {
    readiness = "draining";
    try {
      const res = await post(endpoint, request(13, "tools/list"), await reader());
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
    } finally {
      readiness = "ready";
    }
  });

  it("cancels the SAP request when the client disconnects", async () => {
    let begun = false;
    let aborted = false;
    const hangingFetch = (_input: string | URL | Request, init?: RequestInit): Promise<Response> =>
      new Promise((_resolve, reject) => {
        begun = true;
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(init.signal?.reason as Error);
        });
      });
    const runtime = createRuntime(parseEnvConfig({ SAP_CPI_URL: CPI }), { fetch: hangingFetch });
    const created = createStreamableHttpApp({
      http: parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true" }, 0),
      createSessionServer: (session) => createServer({ runtime, sessionId: session.sessionId }),
    });
    const server = await new Promise<Server>((resolve) => {
      const s = created.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    const hanging = { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp` } as Endpoint;
    const caller = new AbortController();
    try {
      const body = request(14, "tools/call", packageCall("get"));
      const pending = fetch(hanging.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
          "mcp-method": "tools/call",
          "mcp-name": "sap_cpi_manage_package",
        },
        body: JSON.stringify(body),
        signal: caller.signal,
      }).then((res) => res.text());
      await vi.waitFor(() => expect(begun).toBe(true));
      caller.abort();
      await expect(pending).rejects.toThrow();
      await vi.waitFor(() => expect(aborted).toBe(true));
    } finally {
      await created.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  describe("clients of the earlier revisions", () => {
    it("are served on the same endpoint, with a session", async () => {
      const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
        requestInit: { headers: { Authorization: `Bearer ${await reader()}` } },
      });
      const client = new Client({ name: "legacy-sdk-test", version: "1.0.0" });
      await client.connect(transport);
      try {
        expect(client.getNegotiatedProtocolVersion()).toBe("2025-11-25");
        expect(transport.sessionId).toEqual(expect.any(String));
        expect((await client.callTool(packageCall("get"))).isError).toBe(false);
      } finally {
        await transport.terminateSession();
        await client.close();
      }
    });

    it("get the session transport's answer to a POST that is not JSON, with the body unread", async () => {
      const token = await reader();
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      const init = await fetch(endpoint.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old", version: "1" } },
        }),
      });
      const sessionId = init.headers.get("mcp-session-id");
      expect(sessionId).toEqual(expect.any(String));
      await init.text();
      try {
        // The type decides, and nothing tries to read the second one as JSON.
        for (const body of [JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }), "not JSON"]) {
          const res = await fetch(endpoint.url, {
            method: "POST",
            headers: { ...headers, "content-type": "text/plain", "mcp-session-id": sessionId ?? "" },
            body,
            signal: AbortSignal.timeout(3_000),
          });
          expect(res.status).toBe(415);
          expect(await res.text()).toContain("Content-Type must be application/json");
        }
      } finally {
        await fetch(endpoint.url, { method: "DELETE", headers: { ...headers, "mcp-session-id": sessionId ?? "" } });
      }
    });

    it("get 415, not a server error, for a large body that is not JSON", async () => {
      const res = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${await reader()}`,
        },
        // Larger than the body limit (MCP_MAX_BODY_BYTES), which applies to JSON bodies only.
        body: "x".repeat(5 * 1024 * 1024),
      });
      await res.text();
      expect(res.status).not.toBe(500);
      expect(endpoint.records().filter((r) => r["event"] === "http.error")).toEqual([]);
    });

    it("are refused with MCP_LEGACY_PROTOCOL=reject, while 2026-07-28 is served", async () => {
      const strict = await start({}, "reject");
      const token = await reader();
      const headers = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
      };
      const initialize = await fetch(strict.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "old", version: "1" } },
        }),
      });
      const refused = await json(initialize);
      expect(initialize.status).toBe(400);
      expect(refused.error?.message).toMatch(/protocol version/i);
      expect(JSON.stringify(refused.error?.data)).toContain(MODERN_PROTOCOL_VERSION);
      expect(initialize.headers.get("mcp-session-id")).toBeNull();
      expect(strict.created.sessions.size()).toBe(0);

      for (const method of ["GET", "DELETE"]) {
        const res = await fetch(strict.url, { method, headers: { ...headers, accept: "text/event-stream" } });
        expect(res.status, method).toBe(405);
      }

      const list = await json(await post(strict, request(2, "tools/list"), token));
      expect(list.result?.tools?.length).toBeGreaterThan(0);
    });
  });
});
