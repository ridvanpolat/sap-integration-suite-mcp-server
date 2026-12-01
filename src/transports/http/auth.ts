/**
 * src/transports/http/auth.ts
 *
 * Inbound authentication for the HTTP transports (docs/adr/0002):
 *   - JwtAccessTokenVerifier: validates JWT access tokens (signature via the
 *     issuer's JWKS, iss, aud, exp/nbf, algorithm allowlist) and maps them to
 *     the SDK's AuthInfo, expanding hierarchical scopes;
 *   - protectedResourceMetadata: the RFC 9728 document;
 *   - createBearerAuth: the SDK's requireBearerAuth middleware with the
 *     resource_metadata challenge.
 */

import type { RequestHandler } from "express";
import type * as JoseModule from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { InvalidTokenError, ServerError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { expandScopes } from "../../core/access.js";
import { isSecureOrLoopbackUrl } from "../../config/shared.js";
import type { AuthConfig } from "../../config/http.js";

const DISCOVERY_TIMEOUT_MS = 5_000;

/** `jose` is loaded on first use, so processes without inbound authentication never pay for it. */
type Jose = typeof JoseModule;
let josePromise: Promise<Jose> | undefined;
function loadJose(): Promise<Jose> {
  josePromise ??= import("jose");
  return josePromise;
}

/**
 * RFC 9728 metadata URL: `/.well-known/oauth-protected-resource` inserted
 * between the origin and the path of the resource identifier.
 */
export function protectedResourceMetadataUrl(resourceUrl: string): string {
  const url = new URL(resourceUrl);
  const path = url.pathname === "/" ? "" : url.pathname.replace(/\/+$/, "");
  return `${url.origin}/.well-known/oauth-protected-resource${path}`;
}

/** Subject of a validated token (used for session binding, quotas and audit records). */
export function authSubject(auth: AuthInfo | undefined): string | undefined {
  const subject = auth?.extra?.["subject"];
  if (typeof subject === "string" && subject.length > 0) return subject;
  return auth?.clientId || undefined;
}

function parseScopes(payload: JWTPayload): string[] {
  const out: string[] = [];
  for (const claim of [payload["scope"], payload["scp"]]) {
    if (typeof claim === "string") out.push(...claim.split(/\s+/).filter(Boolean));
    else if (Array.isArray(claim)) out.push(...claim.filter((s): s is string => typeof s === "string"));
  }
  return [...new Set(out)];
}

/** RFC 8414 metadata location: /.well-known/oauth-authorization-server inserted before the issuer path. */
function oauthMetadataUrl(issuer: string): string {
  const url = new URL(issuer);
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}/.well-known/oauth-authorization-server${path === "/" ? "" : path}`;
}

async function fetchJson(url: string): Promise<{ ok: boolean; body: unknown }> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, body: undefined };
  }
  return { ok: true, body: await response.json() };
}

/** Resolves the JWKS URI from OpenID Connect discovery, then RFC 8414 metadata. */
async function discoverJwksUri(issuer: string): Promise<string> {
  const candidates = [`${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`, oauthMetadataUrl(issuer)];
  for (const url of candidates) {
    const { ok, body } = await fetchJson(url);
    if (!ok || !body || typeof body !== "object") continue;
    const meta = body as { issuer?: unknown; jwks_uri?: unknown };
    if (meta.issuer !== issuer) {
      throw new Error(
        `Authorization server metadata at ${url} names issuer ${String(meta.issuer)}, expected ${issuer}`,
      );
    }
    if (typeof meta.jwks_uri === "string" && isSecureOrLoopbackUrl(meta.jwks_uri)) return meta.jwks_uri;
    throw new Error(`Authorization server metadata at ${url} has no usable jwks_uri`);
  }
  throw new Error(`No authorization server metadata found for issuer ${issuer}`);
}

export class JwtAccessTokenVerifier implements OAuthTokenVerifier {
  private keySet?: JWTVerifyGetKey;
  private pending?: Promise<JWTVerifyGetKey>;

  constructor(private readonly config: AuthConfig) {}

  /** Single-flight key set resolution; a failed discovery is retried on the next request. */
  private async keys(): Promise<JWTVerifyGetKey> {
    if (this.keySet) return this.keySet;
    this.pending ??= (async () => {
      try {
        const uri = this.config.jwksUri ?? (await discoverJwksUri(this.config.issuer));
        const { createRemoteJWKSet } = await loadJose();
        this.keySet = createRemoteJWKSet(new URL(uri), {
          timeoutDuration: DISCOVERY_TIMEOUT_MS,
          cooldownDuration: 30_000,
        });
        return this.keySet;
      } finally {
        this.pending = undefined;
      }
    })();
    return this.pending;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let keys: JWTVerifyGetKey;
    try {
      keys = await this.keys();
    } catch {
      throw new ServerError("The authorization server's signing keys are unavailable");
    }
    const { jwtVerify, errors: joseErrors } = await loadJose();
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(token, keys, {
        issuer: this.config.issuer,
        audience: [...this.config.audience],
        algorithms: [...this.config.algorithms],
        clockTolerance: this.config.clockToleranceSeconds,
        requiredClaims: ["exp"],
      }));
    } catch (err) {
      if (err instanceof joseErrors.JWKSTimeout)
        throw new ServerError("Timed out fetching the authorization server's signing keys");
      if (err instanceof joseErrors.JWTExpired) throw new InvalidTokenError("Token has expired");
      throw new InvalidTokenError("Invalid access token");
    }
    const clientId = [payload["client_id"], payload["azp"], payload["cid"], payload.sub].find(
      (v): v is string => typeof v === "string" && v.length > 0,
    );
    return {
      token,
      clientId: clientId ?? "unknown",
      scopes: expandScopes(parseScopes(payload), this.config.scopes),
      expiresAt: payload.exp,
      extra: { subject: payload.sub, issuer: payload.iss },
    };
  }
}

/** Path of the RFC 9728 metadata document for the configured resource. */
export function protectedResourceMetadataPaths(config: AuthConfig): { url: string; paths: string[] } {
  const url = protectedResourceMetadataUrl(config.resourceUrl);
  const path = new URL(url).pathname;
  return { url, paths: [...new Set([path, "/.well-known/oauth-protected-resource"])] };
}

export function protectedResourceMetadata(config: AuthConfig): Record<string, unknown> {
  return {
    resource: config.resourceUrl,
    authorization_servers: [config.issuer],
    scopes_supported: [config.scopes.read, config.scopes.write, config.scopes.destructive],
    bearer_methods_supported: ["header"],
    resource_name: "SAP Integration Suite MCP Server",
  };
}

/** Bearer middleware: 401 with a resource_metadata challenge; the read scope is the minimum for any request. */
export function createBearerAuth(
  config: AuthConfig,
  verifier: OAuthTokenVerifier = new JwtAccessTokenVerifier(config),
): RequestHandler {
  return requireBearerAuth({
    verifier,
    requiredScopes: [config.scopes.read],
    resourceMetadataUrl: protectedResourceMetadataPaths(config).url,
  });
}
