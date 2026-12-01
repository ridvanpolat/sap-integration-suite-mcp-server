/**
 * tests/transports/http-security.test.ts
 *
 * In-process tests of the HTTP security controls with real JWTs from a local
 * issuer: per-call scope enforcement, subject-bound sessions, per-client
 * session quota, rate limiting and the CORS allowlist.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createStreamableHttpApp, type StreamableHttpApp } from "../../src/transports/http/streamable-app.js";
import { parseHttpConfig } from "../../src/config/http.js";
import { createServer } from "../../src/app.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { createRuntime } from "../../src/runtime.js";
import { createFetchRecorder } from "../characterization/harness.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";

const AUDIENCE = "https://mcp.example.test/mcp";

async function listen(app: StreamableHttpApp["app"]): Promise<{ server: Server; url: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => {
      resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    });
  });
}

async function connect(
  url: string,
  token: string,
): Promise<{ client: Client; transport: StreamableHTTPClientTransport }> {
  const transport = new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: "http-security-test", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

const INIT_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
});
const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };

describe("HTTP security controls (in-process)", () => {
  const recorder = createFetchRecorder();
  let issuer: TestIssuer;
  let created: StreamableHttpApp;
  let server: Server;
  let url: string;

  beforeAll(async () => {
    issuer = await startTestIssuer({ audience: AUDIENCE });
    const http = parseHttpConfig(
      {
        MCP_AUTH_ISSUER: issuer.issuer,
        MCP_AUTH_AUDIENCE: AUDIENCE,
        MCP_MAX_SESSIONS_PER_CLIENT: "2",
        MCP_RATE_LIMIT_PER_MINUTE: "40",
        MCP_CORS_ORIGINS: "https://console.example.test",
      },
      0,
    );
    // SAP is stubbed through the runtime's fetch seam; nothing leaves the process.
    const runtime = createRuntime(parseEnvConfig({ SAP_CPI_URL: "https://cpi.example.test" }), {
      fetch: recorder.fetchImpl,
    });
    created = createStreamableHttpApp({
      http,
      createSessionServer: (session) =>
        createServer({ runtime, enforceScopes: session.authenticated, scopes: session.scopes }),
    });
    ({ server, url } = await listen(created.app));
  });

  afterAll(async () => {
    await created.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await issuer.close();
  });

  it("rejects a destructive tool call for a read-only token before any upstream request", async () => {
    const { client } = await connect(url, await issuer.sign({ sub: "reader", scope: "sap.read" }));
    try {
      recorder.calls.length = 0;
      const result = await client.callTool({
        name: "sap_cpi_manage_package",
        arguments: { action: "delete", packageId: "P1" },
      });
      expect(recorder.calls).toHaveLength(0);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("INSUFFICIENT_SCOPE");
      expect(JSON.stringify(result.content)).toContain("sap.destructive");
    } finally {
      await client.close();
    }
  });

  it("lets a broader scope satisfy narrower operations (scope hierarchy)", async () => {
    const { client } = await connect(url, await issuer.sign({ sub: "admin", scope: "sap.destructive" }));
    try {
      const tools = await client.listTools();
      expect(tools.tools.length).toBeGreaterThan(0);
      const result = await client.callTool({
        name: "sap_cpi_manage_package",
        arguments: { action: "get", packageId: "P1" },
      });
      expect(result.isError).toBe(false);
      expect(recorder.calls.some((c) => c.url === "https://cpi.example.test/api/v1/IntegrationPackages('P1')")).toBe(
        true,
      );
    } finally {
      await client.close();
    }
  });

  it("binds a session to its subject", async () => {
    const owner = await connect(url, await issuer.sign({ sub: "alice" }));
    try {
      const sessionId = owner.transport.sessionId;
      expect(sessionId).toBeTruthy();
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: {
          ...MCP_HEADERS,
          authorization: `Bearer ${await issuer.sign({ sub: "mallory" })}`,
          "mcp-session-id": String(sessionId),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      expect(res.status).toBe(404);
    } finally {
      await owner.client.close();
    }
  });

  it("enforces the per-client session quota", async () => {
    const token = await issuer.sign({ sub: "quota-user" });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
        body: INIT_BODY,
      });
      statuses.push(res.status);
      await res.body?.cancel();
    }
    expect(statuses).toEqual([200, 200, 429]);
  });

  it("allows CORS only for allowlisted origins", async () => {
    const allowed = await fetch(`${url}/health`, { headers: { origin: "https://console.example.test" } });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("https://console.example.test");
    // MCP endpoints refuse foreign origins (DNS-rebinding rule); probes reveal nothing and stay open.
    const denied = await fetch(`${url}/mcp`, { method: "POST", headers: { origin: "https://attacker.example" } });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    const probe = await fetch(`${url}/health`, { headers: { origin: "https://attacker.example" } });
    expect(probe.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("rate-limits a client per minute", async () => {
    const token = await issuer.sign({ sub: "burst-user" });
    let limited: Response | undefined;
    for (let i = 0; i < 45 && !limited; i++) {
      const res = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { ...MCP_HEADERS, authorization: `Bearer ${token}`, "mcp-session-id": "unknown" },
        body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list" }),
      });
      if (res.status === 429) limited = res;
      else await res.body?.cancel();
    }
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
