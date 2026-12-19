/**
 * tests/transports/auth-and-probes.test.ts
 *
 * JWT verifier rules (discovery with exact issuer match, scope claims,
 * hierarchy expansion) and the public liveness/readiness probes.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { OAuthError } from "@modelcontextprotocol/server";
import { JwtAccessTokenVerifier, protectedResourceMetadataUrl } from "../../src/transports/http/auth.js";
import { createStreamableHttpApp } from "../../src/transports/http/streamable-app.js";
import { parseHttpConfig, type AuthConfig } from "../../src/config/http.js";
import { createServer as createMcpServer } from "../../src/app.js";
import { DEFAULT_SCOPES } from "../../src/core/access.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";

const AUDIENCE = "https://mcp.example.test/mcp";

function authConfig(issuer: string, overrides: Partial<AuthConfig> = {}): AuthConfig {
  return {
    issuer,
    audience: [AUDIENCE],
    algorithms: ["RS256"],
    clockToleranceSeconds: 5,
    resourceUrl: AUDIENCE,
    scopes: DEFAULT_SCOPES,
    scopeClaims: ["scope", "scp"],
    scopePrefix: "",
    subjectClaim: "sub",
    allowedClients: [],
    ...overrides,
  };
}

describe("JwtAccessTokenVerifier", () => {
  let issuer: TestIssuer;

  beforeAll(async () => {
    issuer = await startTestIssuer({ audience: AUDIENCE });
  });
  afterAll(async () => {
    await issuer.close();
  });

  it("discovers the JWKS, expands hierarchical scopes and maps the subject", async () => {
    const verifier = new JwtAccessTokenVerifier(authConfig(issuer.issuer));
    const info = await verifier.verifyAccessToken(
      await issuer.sign({ sub: "alice", scope: "sap.write", client_id: "cli-1" }),
    );
    expect(info.clientId).toBe("cli-1");
    expect([...info.scopes].sort()).toEqual(["sap.read", "sap.write"]);
    expect(info.extra).toMatchObject({ subject: "alice", issuer: issuer.issuer });
    expect(typeof info.expiresAt).toBe("number");
  });

  it("reads array-valued scope claims (scp, XSUAA-style scope arrays)", async () => {
    const verifier = new JwtAccessTokenVerifier(authConfig(issuer.issuer, { jwksUri: issuer.jwksUri }));
    const info = await verifier.verifyAccessToken(await issuer.sign({ scope: undefined, scp: ["sap.destructive"] }));
    expect([...info.scopes].sort()).toEqual(["sap.destructive", "sap.read", "sap.write"]);
  });

  it("refuses metadata whose issuer differs from the configured issuer (mix-up protection)", async () => {
    const verifier = new JwtAccessTokenVerifier(authConfig(`${issuer.issuer}/`));
    const error = await verifier.verifyAccessToken(await issuer.sign()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OAuthError);
    expect(error).toMatchObject({ code: "server_error" });
    expect((error as Error).message).toBe("The authorization server's signing keys are unavailable");
  });

  it("builds the RFC 9728 metadata URL", () => {
    expect(protectedResourceMetadataUrl("https://mcp.example.test/mcp")).toBe(
      "https://mcp.example.test/.well-known/oauth-protected-resource/mcp",
    );
    expect(protectedResourceMetadataUrl("https://mcp.example.test")).toBe(
      "https://mcp.example.test/.well-known/oauth-protected-resource",
    );
  });
});

describe("public probes", () => {
  let server: Server;
  let url: string;
  let state: "ready" | "degraded" | "draining" = "ready";
  let close: () => Promise<void>;

  beforeAll(async () => {
    const created = createStreamableHttpApp({
      http: parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true" }, 0),
      readiness: () => state,
      createSessionServer: () => createMcpServer(),
    });
    close = created.close;
    server = createServer(created.app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("reports liveness and readiness without internal details", async () => {
    expect(await (await fetch(`${url}/livez`)).json()).toEqual({ status: "ok" });
    const ready = await fetch(`${url}/readyz`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
    state = "degraded";
    expect(await (await fetch(`${url}/readyz`)).json()).toEqual({ status: "degraded" });
  });

  it("answers probes regardless of the Host allowlist (orchestrators probe by IP)", async () => {
    const created = createStreamableHttpApp({
      http: parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true", MCP_ALLOWED_HOSTS: "mcp.example.test" }, 0),
      createSessionServer: () => createMcpServer(),
    });
    const probeServer = createServer(created.app);
    await new Promise<void>((resolve) => probeServer.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(probeServer.address() as AddressInfo).port}`;
    try {
      expect((await fetch(`${base}/livez`)).status).toBe(200);
      expect((await fetch(`${base}/readyz`)).status).toBe(200);
      // MCP endpoints still enforce the allowlist.
      expect((await fetch(`${base}/mcp`, { method: "POST" })).status).toBe(403);
    } finally {
      await created.close();
      await new Promise<void>((resolve) => probeServer.close(() => resolve()));
    }
  });

  it("fails readiness and refuses new sessions while draining", async () => {
    state = "draining";
    expect((await fetch(`${url}/readyz`)).status).toBe(503);
    const init = await fetch(`${url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
      }),
    });
    expect(init.status).toBe(503);
    state = "ready";
  });
});
