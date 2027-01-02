/**
 * tests/transports/entra-tokens.test.ts
 *
 * Token options for identity providers that shape access tokens differently from RFC 9068, with
 * Microsoft Entra ID as the reference: scopes in `scp` or `roles`, scope names requested with an
 * `api://<application id>/` prefix, the client application in `azp` or `appid`, a stable user id in
 * `oid`, and an allowlist of client applications. The tokens are minted by the local test issuer
 * with Entra's claim layout; no Entra tenant is involved.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { OAuthError } from "@modelcontextprotocol/server";
import { JwtAccessTokenVerifier, advertisedScopes, protectedResourceMetadata } from "../../src/transports/http/auth.js";
import { createStreamableHttpApp, type StreamableHttpApp } from "../../src/transports/http/streamable-app.js";
import { parseHttpConfig, type AuthConfig } from "../../src/config/http.js";
import { createServer } from "../../src/app.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { createRuntime } from "../../src/runtime.js";
import { createLogger } from "../../src/core/logger.js";
import { createFetchRecorder } from "../characterization/harness.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";

/** Application (client) id of the server's app registration: the `aud` of Entra v2 access tokens. */
const API_APP = "11111111-2222-4333-8444-555555555555";
const AGENT_APP = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER_APP = "99999999-8888-4777-8666-555555555555";
const USER_OID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const PREFIX = `api://${API_APP}/`;
const PUBLIC_URL = "https://mcp.example.test/mcp";

let issuer: TestIssuer;

beforeAll(async () => {
  issuer = await startTestIssuer({ audience: API_APP });
});
afterAll(async () => {
  await issuer.close();
});

function entraEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    MCP_AUTH_ISSUER: issuer.issuer,
    MCP_AUTH_AUDIENCE: API_APP,
    MCP_PUBLIC_URL: PUBLIC_URL,
    MCP_AUTH_SCOPE_CLAIMS: "scp,roles",
    MCP_AUTH_SCOPE_PREFIX: PREFIX,
    MCP_AUTH_SUBJECT_CLAIM: "oid",
    MCP_AUTH_ALLOWED_CLIENTS: AGENT_APP,
    ...overrides,
  };
}
const authOf = (overrides: Record<string, string> = {}): AuthConfig =>
  parseHttpConfig(entraEnv(overrides), 0).auth as AuthConfig;

/** Delegated (user) token as Entra v2 issues it: short scope names in `scp`, the client in `azp`. */
const delegated = (claims: Record<string, unknown> = {}) =>
  issuer.sign({ scope: undefined, scp: "sap.read", azp: AGENT_APP, oid: USER_OID, sub: "pairwise-subject", ...claims });

describe("configuration", () => {
  it("reads the token options and keeps the defaults of RFC 9068 tokens", () => {
    expect(authOf()).toMatchObject({
      audience: [API_APP],
      resourceUrl: PUBLIC_URL,
      scopeClaims: ["scp", "roles"],
      scopePrefix: PREFIX,
      subjectClaim: "oid",
      allowedClients: [AGENT_APP],
    });
    const defaults = parseHttpConfig({ MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: PUBLIC_URL }, 0).auth;
    expect(defaults).toMatchObject({
      scopeClaims: ["scope", "scp"],
      scopePrefix: "",
      subjectClaim: "sub",
      allowedClients: [],
    });
  });

  it("rejects claim names and prefixes that cannot be used safely", () => {
    expect(() => authOf({ MCP_AUTH_SCOPE_CLAIMS: "scp,ro les" })).toThrow(/claim name/);
    expect(() => authOf({ MCP_AUTH_SUBJECT_CLAIM: 'o"id' })).toThrow(/claim name/);
    expect(() => authOf({ MCP_AUTH_SCOPE_PREFIX: 'api://x/" ' })).toThrow(/spaces, quotes/);
  });

  it("needs the public URL when the audience is an application id", () => {
    expect(() => parseHttpConfig({ MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: API_APP }, 0)).toThrow(
      /MCP_PUBLIC_URL is required/,
    );
  });
});

describe("JwtAccessTokenVerifier with Entra-shaped tokens", () => {
  const verify = async (token: string, overrides: Record<string, string> = {}) =>
    new JwtAccessTokenVerifier(authOf(overrides)).verifyAccessToken(token);

  it("accepts a delegated token: scopes from scp, client from azp, subject from oid", async () => {
    const info = await verify(await delegated({ scp: "sap.read sap.write" }));
    expect(info.clientId).toBe(AGENT_APP);
    expect(info.extra).toMatchObject({ subject: USER_OID });
    // Plain and prefixed names, so that checks against either form match.
    expect([...info.scopes].sort()).toEqual(
      ["sap.read", "sap.write", `${PREFIX}sap.read`, `${PREFIX}sap.write`].sort(),
    );
  });

  it("accepts an application token: scopes from roles, client from appid (v1) or azp (v2)", async () => {
    const info = await verify(
      await issuer.sign({ scope: undefined, roles: ["sap.destructive"], appid: AGENT_APP, oid: "sp-object-id" }),
    );
    expect(info.clientId).toBe(AGENT_APP);
    expect(info.extra).toMatchObject({ subject: "sp-object-id" });
    expect(info.scopes).toEqual(expect.arrayContaining(["sap.read", "sap.write", "sap.destructive"]));
  });

  it.each([PREFIX, `${PUBLIC_URL}/`])("accepts a role with the prefix %s", async (prefix) => {
    // Entra refuses a role that has the value of a scope.
    const token = await issuer.sign({ scope: undefined, roles: [`${prefix}sap.read`], azp: AGENT_APP });
    const { scopes } = await verify(token, { MCP_AUTH_SCOPE_PREFIX: prefix });
    expect([...scopes].sort()).toEqual([`${prefix}sap.read`, "sap.read"]);
  });

  it("ignores roles unless the claim is configured", async () => {
    const token = await issuer.sign({ scope: undefined, roles: ["sap.destructive"], azp: AGENT_APP });
    expect((await verify(token, { MCP_AUTH_SCOPE_CLAIMS: "scope,scp" })).scopes).toEqual([]);
    expect((await verify(token)).scopes).toContain("sap.destructive");
  });

  it("accepts scope values that carry the prefix", async () => {
    const info = await verify(await delegated({ scp: `${PREFIX}sap.write other-api.read` }));
    expect(info.scopes).toEqual(expect.arrayContaining(["sap.read", "sap.write", `${PREFIX}sap.write`]));
    expect(info.scopes).not.toContain("sap.destructive");
  });

  it("falls back to sub when the subject claim is missing", async () => {
    const info = await verify(await delegated({ oid: undefined }));
    expect(info.extra).toMatchObject({ subject: "pairwise-subject" });
  });

  it("rejects tokens of client applications that are not on the allowlist", async () => {
    for (const token of [
      await delegated({ azp: OTHER_APP }),
      await delegated({ azp: undefined, appid: OTHER_APP }),
      await delegated({ azp: undefined }),
    ]) {
      const error = await verify(token).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(OAuthError);
      expect(error).toMatchObject({ code: "invalid_token" });
      expect((error as Error).message).toBe("The token's client application is not allowed");
    }
    // Without an allowlist every client of the issuer is accepted.
    await expect(verify(await delegated({ azp: OTHER_APP }), { MCP_AUTH_ALLOWED_CLIENTS: "" })).resolves.toMatchObject({
      clientId: OTHER_APP,
    });
  });

  it("rejects a token issued for another API, whatever its scopes", async () => {
    const graph = "00000003-0000-0000-c000-000000000000";
    for (const aud of [graph, `api://${OTHER_APP}`, PUBLIC_URL]) {
      const error = await verify(await delegated({ aud, scp: "sap.destructive" })).catch((e: unknown) => e);
      expect(error, aud).toBeInstanceOf(OAuthError);
      expect(error, aud).toMatchObject({ code: "invalid_token" });
    }
  });

  it("accepts the application id URI as a second audience (v1 tokens)", async () => {
    const info = await verify(await delegated({ aud: `api://${API_APP}` }), {
      MCP_AUTH_AUDIENCE: `${API_APP},api://${API_APP}`,
    });
    expect(info.clientId).toBe(AGENT_APP);
  });
});

/** ADR 0017, section 4: a record names the person behind a call only when the token proves the delegation. */
describe("whom a client acts for", () => {
  const V2 = "https://login.microsoftonline.com/8c2f1b0e-0000-4000-8000-000000000001/v2.0";
  const V1 = "https://sts.windows.net/8c2f1b0e-0000-4000-8000-000000000001/";
  const OKTA_LIKE = "https://acme.example.test/oauth2/default";
  const LOOKALIKE = "https://login.microsoftonline.com.example.test/tenant/v2.0";
  const user = { scp: "sap.read", idtyp: "user" };

  it.each([
    ["an Entra token of a person", V2, { scp: "sap.read" }, USER_OID],
    ["an Entra token that says so itself", V2, user, USER_OID],
    ["an Entra token of version 1.0", V1, { scp: "sap.read" }, USER_OID],
    ["an Entra token of an application", V2, { roles: ["sap.read"] }, undefined],
    ["an Entra token that is `app`, whatever else it holds", V2, { ...user, idtyp: "app" }, undefined],
    ["an Entra token with an empty scope", V2, { scp: "", roles: ["sap.read"] }, undefined],
    ["the same claims from another issuer, which means nothing", OKTA_LIKE, user, undefined],
    ["scopes in a list, as Okta issues them", OKTA_LIKE, { scp: ["sap.read"] }, undefined],
    ["an issuer that looks like Entra", LOOKALIKE, user, undefined],
    ["an acting party beside the subject (RFC 8693), from any issuer", OKTA_LIKE, { act: { sub: "a" } }, USER_OID],
    ["an acting party that isn't one", OKTA_LIKE, { act: "agent" }, undefined],
    ["an empty list of acting parties", OKTA_LIKE, { act: [] }, undefined],
    ["no acting party", OKTA_LIKE, { act: null }, undefined],
  ])("%s", async (_what, iss, claims, actedFor) => {
    const verifier = new JwtAccessTokenVerifier({ ...authOf(), issuer: iss, jwksUri: issuer.jwksUri });
    const token = await issuer.sign({
      iss,
      scope: undefined,
      azp: AGENT_APP,
      oid: USER_OID,
      sub: "pairwise",
      ...claims,
    });
    const { extra } = await verifier.verifyAccessToken(token);
    expect(extra).toMatchObject({ subject: USER_OID, application: AGENT_APP });
    expect(extra?.["actedFor"]).toBe(actedFor);
    // Who isn't proven to be a person can't approve a change either (ADR 0021, section 5).
    const act = "act" in claims && typeof claims.act === "object" ? claims.act : undefined;
    const ids = [AGENT_APP, ...(actedFor ? [] : ["pairwise", USER_OID]), ...(act && "sub" in act ? [act.sub] : [])];
    expect(extra?.["programIds"]).toEqual(ids);
  });

  it("every party of a chain that acts for a person is a program", async () => {
    const act = { sub: "agent-1", client_id: "client-1", act: { sub: "agent-2", act: { sub: AGENT_APP } } };
    const token = await issuer.sign({ scope: undefined, azp: AGENT_APP, appid: "old-name", oid: USER_OID, act });
    const { extra } = await new JwtAccessTokenVerifier(authOf()).verifyAccessToken(token);
    expect(extra?.["actedFor"]).toBe(USER_OID);
    expect(extra?.["programIds"]).toEqual([AGENT_APP, "old-name", "agent-1", "client-1", "agent-2"]);
  });

  it("a program is known by its object ID as well, whichever claim names callers", async () => {
    const verifier = new JwtAccessTokenVerifier(authOf({ MCP_AUTH_SUBJECT_CLAIM: "sub" }));
    const token = await issuer.sign({ azp: AGENT_APP, oid: USER_OID, sub: "pairwise" });
    expect((await verifier.verifyAccessToken(token)).extra?.["programIds"]).toEqual([AGENT_APP, "pairwise", USER_OID]);
  });

  it("an approval is no access token, even if one issuer signs both and names scopes", async () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: issuer.issuer,
      aud: authOf().audience[0],
      sub: "ann",
      azp: AGENT_APP,
      client_id: AGENT_APP,
      scope: "sap.destructive",
      iat: now,
      exp: now + 300,
    };
    const verifier = new JwtAccessTokenVerifier(authOf());
    await expect(verifier.verifyAccessToken(await issuer.signClaims(claims, { typ: "at+jwt" }))).resolves.toBeDefined();
    for (const typ of ["change-approval+jwt", "application/Change-Approval+JWT"]) {
      await expect(verifier.verifyAccessToken(await issuer.signClaims(claims, { typ }))).rejects.toThrow(
        "An approval isn't an access token",
      );
    }
  });

  it("a type that isn't a text is refused, and isn't a failure of this server", async () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: issuer.issuer,
      aud: authOf().audience[0],
      sub: "ann",
      azp: AGENT_APP,
      iat: now,
      exp: now + 300,
    };
    const verifier = new JwtAccessTokenVerifier(authOf());
    for (const typ of [1, null, true, ["at+jwt"], {}]) {
      const token = await issuer.signClaims(claims, { typ } as unknown as { typ: string });
      await expect(verifier.verifyAccessToken(token)).rejects.toMatchObject({ code: "invalid_token" });
    }
  });

  it("nobody's name is made up when the token names no client", async () => {
    const verifier = new JwtAccessTokenVerifier({ ...authOf({ MCP_AUTH_ALLOWED_CLIENTS: "" }) });
    const { clientId, extra } = await verifier.verifyAccessToken(
      await issuer.sign({ scope: undefined, scp: "sap.read", sub: "service-1" }),
    );
    expect(clientId).toBe("service-1");
    expect(extra?.["application"]).toBeUndefined();
  });
});

describe("metadata and requests", () => {
  let app: StreamableHttpApp;
  let server: Server;
  let url: string;
  let recorder: ReturnType<typeof createFetchRecorder>;
  type Json = Record<string, unknown>;
  const audits: Json[] = [];

  beforeAll(async () => {
    const http = parseHttpConfig(entraEnv({ MCP_STATELESS: "true" }), 0);
    recorder = createFetchRecorder();
    const runtime = createRuntime(parseEnvConfig({ SAP_CPI_URL: "https://cpi.example.test" }), {
      fetch: recorder.fetchImpl,
      auditLogger: createLogger({ level: "info", sink: (line) => audits.push(JSON.parse(line) as Json) }),
    });
    app = createStreamableHttpApp({
      http,
      readiness: () => "ready",
      createSessionServer: (session) =>
        createServer({
          runtime,
          enforceScopes: session.authenticated,
          scopes: session.scopes,
          sessionId: session.sessionId,
          grantedScopes: session.grantedScopes,
        }),
    });
    server = await new Promise<Server>((resolve) => {
      const s = app.app.listen(0, "127.0.0.1", () => resolve(s));
    });
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const post = (body: Record<string, unknown>, token?: string) =>
    fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    });

  async function resultOf(res: Response): Promise<Json> {
    const text = await res.text();
    const json = res.headers.get("content-type")?.includes("text/event-stream")
      ? text
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => JSON.parse(line.slice(6)) as Json)
          .find((m) => m["id"] !== undefined)
      : (JSON.parse(text) as Json);
    return (json?.["result"] ?? json ?? {}) as Json;
  }

  it("advertises the scope names as clients have to request them", async () => {
    const auth = authOf();
    expect(advertisedScopes(auth)).toEqual([`${PREFIX}sap.read`, `${PREFIX}sap.write`, `${PREFIX}sap.destructive`]);
    expect(protectedResourceMetadata(auth)).toMatchObject({
      resource: PUBLIC_URL,
      authorization_servers: [issuer.issuer],
      scopes_supported: [`${PREFIX}sap.read`, `${PREFIX}sap.write`, `${PREFIX}sap.destructive`],
    });
    const served = await (await fetch(`${url}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(served).toMatchObject({ resource: PUBLIC_URL, scopes_supported: advertisedScopes(auth) });
  });

  it("challenges a request without a token and points at the metadata", async () => {
    const res = await post({ method: "tools/list" });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("names the prefixed read scope when a token has no scope of this server", async () => {
    const res = await post({ method: "tools/list" }, await delegated({ scp: "other-api.read" }));
    expect(res.status).toBe(403);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain(`scope="${PREFIX}sap.read"`);
  });

  it("rejects a token of another client application before any tool is listed", async () => {
    const res = await post({ method: "tools/list" }, await delegated({ azp: OTHER_APP, scp: "sap.destructive" }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("offers each caller the tools of its own scopes and enforces them per call", async () => {
    const actions = async (token: string) => {
      const { tools } = (await resultOf(await post({ method: "tools/list" }, token))) as {
        tools: Array<{ name: string; inputSchema: { properties: { action?: { enum?: string[] } } } }>;
      };
      return tools.find((t) => t.name === "sap_cpi_manage_package")?.inputSchema.properties.action?.enum;
    };
    expect(await actions(await delegated({ scp: "sap.read" }))).toEqual(["get", "list_artifacts"]);
    expect(await actions(await delegated({ scp: "sap.read sap.write" }))).toEqual([
      "get",
      "create",
      "update",
      "list_artifacts",
    ]);
    expect(
      await actions(await issuer.sign({ scope: undefined, roles: ["sap.destructive"], azp: AGENT_APP })),
    ).toContain("delete");

    // A read token cannot delete, even when it sends the call anyway.
    const before = recorder.calls.length;
    const denied = await post(
      {
        method: "tools/call",
        params: { name: "sap_cpi_manage_package", arguments: { action: "delete", packageId: "P" } },
      },
      await delegated({ scp: "sap.read" }),
    );
    const body = await denied.text();
    expect(body).toMatch(/"isError":true|"error":/);
    expect(recorder.calls.length).toBe(before);
    // The attempt is on record with the caller, although the action was not offered to it.
    expect(audits).toEqual([
      expect.objectContaining({
        event: "audit",
        subject: USER_OID,
        clientId: AGENT_APP,
        toolName: "sap_cpi_manage_package",
        action: "delete",
        outcome: "denied",
        errorCode: "INSUFFICIENT_SCOPE",
        offered: false,
        targets: { packageId: "P" },
      }),
    ]);
    expect(String(audits[0]?.["correlationId"])).toMatch(/^[0-9a-f]{16}\.1$/);

    // A write token reads and writes with the scopes of its own request.
    const allowed = await resultOf(
      await post(
        {
          method: "tools/call",
          params: { name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "P" } },
        },
        await delegated({ scp: "sap.write" }),
      ),
    );
    expect(allowed["isError"]).toBe(false);
  });
});
