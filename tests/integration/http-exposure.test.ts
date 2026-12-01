/**
 * tests/integration/http-exposure.test.ts
 *
 * Regression tests for finding S1 (unauthenticated HTTP transports open
 * to any origin). Each entry point runs as a child process exactly as an
 * operator starts it; nothing here reaches beyond 127.0.0.1.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { request as httpRequest } from "node:http";
import { spawnEntry, type SpawnedEntry } from "../support/spawn-entry.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "exposure-test", version: "1.0.0" } },
});

const MCP_HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const LISTENING = /listening/i;
const AUDIENCE = "https://mcp.example.test/mcp";

function rawRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: options.method ?? "GET", headers: options.headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => {
        body += c;
        // SSE streams stay open; the first event is enough for these assertions.
        if (res.headers["content-type"]?.includes("text/event-stream") && body.includes("\n\n")) req.destroy();
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      res.on("close", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

const ENTRIES = [
  {
    name: "streamable-http",
    entry: "src/streamable-http.ts" as const,
    probe: { method: "POST", path: "/mcp", body: INITIALIZE },
  },
  { name: "sse", entry: "src/sse.ts" as const, probe: { method: "GET", path: "/sse", body: undefined } },
];

describe.each(ENTRIES)("$name transport exposure (S1)", ({ entry, probe }) => {
  it("refuses to start without inbound authentication unless MCP_ALLOW_UNAUTHENTICATED=true", async () => {
    const server = await spawnEntry(entry, {});
    try {
      const outcome = await Promise.race([
        server.exited.then((code) => ({ exited: true, code })),
        server.waitForStderr(LISTENING, 12_000).then((listening) => ({ exited: false, listening })),
      ]);
      expect(outcome).toMatchObject({ exited: true });
      expect((outcome as { code: number | null }).code).not.toBe(0);
      expect(server.stderr()).toContain("MCP_ALLOW_UNAUTHENTICATED");
    } finally {
      await server.stop();
    }
  });

  describe("with MCP_ALLOW_UNAUTHENTICATED=true", () => {
    let server: SpawnedEntry;

    beforeAll(async () => {
      server = await spawnEntry(entry, { MCP_ALLOW_UNAUTHENTICATED: "true" });
      expect(await server.waitForStderr(LISTENING)).toBe(true);
    });
    afterAll(async () => {
      await server.stop();
    });

    it("binds to the loopback interface by default and warns about the missing authentication", () => {
      expect(server.stderr()).toMatch(/(http:\/\/127\.0\.0\.1:\d+|"host":"127\.0\.0\.1")/);
      expect(server.stderr()).toMatch(/warn/i);
      expect(server.stderr()).toContain("MCP_ALLOW_UNAUTHENTICATED");
    });

    it("gives a foreign Origin no CORS allowance and rejects it", async () => {
      const res = await rawRequest(`${server.baseUrl}${probe.path}`, {
        method: probe.method,
        headers: { ...MCP_HEADERS, origin: "https://attacker.example" },
        body: probe.body,
      });
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
      expect(res.status).toBe(403);
    });

    it("rejects a Host header outside the allowlist (DNS rebinding)", async () => {
      const res = await rawRequest(`${server.baseUrl}${probe.path}`, {
        method: probe.method,
        headers: { ...MCP_HEADERS, host: "attacker.example" },
        body: probe.body,
      });
      expect(res.status).toBe(403);
    });

    it("does not reveal internal counts on the public health endpoint", async () => {
      const res = await rawRequest(`${server.baseUrl}/health`, {});
      expect(res.status).toBe(200);
      expect(res.body).not.toMatch(/session/i);
    });
  });

  describe("with bearer authentication configured", () => {
    let issuer: TestIssuer;
    let server: SpawnedEntry;

    beforeAll(async () => {
      issuer = await startTestIssuer({ audience: AUDIENCE });
      server = await spawnEntry(entry, { MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: AUDIENCE });
      expect(await server.waitForStderr(LISTENING)).toBe(true);
    });
    afterAll(async () => {
      await server.stop();
      await issuer.close();
    });

    it("answers an unauthenticated request with 401 and a resource_metadata challenge", async () => {
      const res = await rawRequest(`${server.baseUrl}${probe.path}`, {
        method: probe.method,
        headers: MCP_HEADERS,
        body: probe.body,
      });
      expect(res.status).toBe(401);
      expect(String(res.headers["www-authenticate"])).toMatch(/^Bearer /);
      expect(String(res.headers["www-authenticate"])).toContain("resource_metadata=");
    });

    it("rejects tokens with a wrong audience, a foreign signature or an expired lifetime", async () => {
      const tokens = [
        await issuer.sign({ aud: "https://other.example.test" }),
        await issuer.signWithForeignKey(),
        await issuer.sign({}, { expiresIn: Math.floor(Date.now() / 1000) - 120 }),
      ];
      for (const token of tokens) {
        const res = await rawRequest(`${server.baseUrl}${probe.path}`, {
          method: probe.method,
          headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
          body: probe.body,
        });
        expect(res.status).toBe(401);
      }
    });

    it("accepts a valid token", async () => {
      const token = await issuer.sign({ scope: "sap.read" });
      const res = await rawRequest(`${server.baseUrl}${probe.path}`, {
        method: probe.method,
        headers: { ...MCP_HEADERS, authorization: `Bearer ${token}` },
        body: probe.body,
      });
      expect(res.status).toBe(200);
    });

    it("publishes OAuth 2.0 Protected Resource Metadata (RFC 9728)", async () => {
      const res = await rawRequest(`${server.baseUrl}/.well-known/oauth-protected-resource/mcp`, {});
      expect(res.status).toBe(200);
      const doc = JSON.parse(res.body) as { resource: string; authorization_servers: string[] };
      expect(doc.resource).toBe(AUDIENCE);
      expect(doc.authorization_servers).toEqual([issuer.issuer]);
    });
  });
});
