/**
 * src/transports/http/auth.ts
 *
 * Inbound authentication for the HTTP transport (docs/adr/0002):
 *   - JwtAccessTokenVerifier: validates JWT access tokens (signature via the
 *     issuer's JWKS, iss, aud, exp/nbf, algorithm allowlist, optional client
 *     allowlist) and maps them to the SDK's AuthInfo, reading scopes from the
 *     configured claims and expanding the scope hierarchy;
 *   - protectedResourceMetadata: the RFC 9728 document;
 *   - createBearerAuth: the SDK's requireBearerAuth middleware with the
 *     resource_metadata challenge.
 */

import type { RequestHandler } from "express";
import type * as JoseModule from "jose";
import type { JWTPayload } from "jose";
import { requireBearerAuth } from "@modelcontextprotocol/express";
import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { expandScopes } from "../../core/access.js";
import { isSecureOrLoopbackUrl } from "../../config/shared.js";
import type { AuthConfig } from "../../config/http.js";

const DISCOVERY_TIMEOUT_MS = 5_000;

/** The token is missing, expired, malformed or not meant for this server: answered with 401. */
export const invalidToken = (message: string): OAuthError => new OAuthError(OAuthErrorCode.InvalidToken, message);
/** The token could not be checked (signing keys unavailable): answered with 500. */
export const verifierUnavailable = (message: string): OAuthError => new OAuthError(OAuthErrorCode.ServerError, message);

/** `jose` is loaded on first use, so processes without inbound authentication never pay for it. */
type Jose = typeof JoseModule;
type KeySet = ReturnType<Jose["createRemoteJWKSet"]>;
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

/** Scope names as clients request them: with the configured prefix. */
export function advertisedScopes(config: Pick<AuthConfig, "scopes" | "scopePrefix">): string[] {
  return [config.scopes.read, config.scopes.write, config.scopes.destructive].map((s) => `${config.scopePrefix}${s}`);
}

/**
 * Scopes from the configured claims (space-separated strings or string arrays), without the
 * request prefix: an authorization server may issue `api://<id>/sap.read` as `sap.read`.
 */
function parseScopes(payload: JWTPayload, config: Pick<AuthConfig, "scopeClaims" | "scopePrefix">): string[] {
  const out: string[] = [];
  for (const name of config.scopeClaims) {
    const claim = payload[name];
    if (typeof claim === "string") out.push(...claim.split(/\s+/).filter(Boolean));
    else if (Array.isArray(claim)) out.push(...claim.filter((s): s is string => typeof s === "string"));
  }
  const prefix = config.scopePrefix;
  return [...new Set(out.map((s) => (prefix && s.startsWith(prefix) ? s.slice(prefix.length) : s)))];
}

/** Issuers of Microsoft Entra ID: tokens of version 2.0, of its national clouds, and of version 1.0. */
const ENTRA_HOSTS: ReadonlySet<string> = new Set([
  "login.microsoftonline.com",
  "login.microsoftonline.us",
  "login.partner.microsoftonline.cn",
  "sts.windows.net",
]);

/**
 * Whether the token proves that somebody delegated access to the client (docs/adr/0017, section 4):
 *   - `act` names the acting party beside the token's subject
 *     (https://www.rfc-editor.org/rfc/rfc8693#section-4.1);
 *   - Entra has `scp` in tokens of users only, and `idtyp` is `app` in a token without one
 *     (https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference). Other
 *     issuers put the scopes of a client that acts for itself into `scp` as well.
 */
function isDelegated({ act, scp, idtyp }: JWTPayload, issuer: string): boolean {
  if (typeof act === "object" && act !== null && !Array.isArray(act)) return true;
  return ENTRA_HOSTS.has(new URL(issuer).hostname) && typeof scp === "string" && scp !== "" && idtyp !== "app";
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
  private keySet?: KeySet;
  private pending?: Promise<KeySet>;

  constructor(private readonly config: AuthConfig) {}

  /** Single-flight key set resolution; a failed discovery is retried on the next request. */
  private async keys(): Promise<KeySet> {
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

  /** Fetches the issuer's signing keys; rejects when they can't be had (`--check`). */
  async fetchKeys(): Promise<void> {
    await (await this.keys()).reload();
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let keys: KeySet;
    try {
      keys = await this.keys();
    } catch {
      throw verifierUnavailable("The authorization server's signing keys are unavailable");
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
        throw verifierUnavailable("Timed out fetching the authorization server's signing keys");
      if (err instanceof joseErrors.JWTExpired) throw invalidToken("Token has expired");
      throw invalidToken("Invalid access token");
    }
    const isName = (v: unknown): v is string => typeof v === "string" && v.length > 0;
    // The client application: `client_id` (RFC 9068), `azp` (OpenID Connect, Entra v2), `appid` (Entra v1).
    const application = [payload["client_id"], payload["azp"], payload["appid"], payload["cid"]].find(isName);
    const allowed = this.config.allowedClients;
    if (allowed.length > 0 && (!application || !allowed.includes(application))) {
      throw invalidToken("The token's client application is not allowed");
    }
    const subject = [payload[this.config.subjectClaim], payload.sub].find(isName);
    const scopes = expandScopes(parseScopes(payload, this.config), this.config.scopes);
    const prefix = this.config.scopePrefix;
    return {
      token,
      clientId: application ?? payload.sub ?? "unknown",
      // Both forms, so that checks against the plain and the prefixed (advertised) names match.
      scopes: prefix ? [...scopes, ...scopes.map((s) => `${prefix}${s}`)] : scopes,
      expiresAt: payload.exp,
      extra: {
        subject,
        issuer: payload.iss,
        // For the audit records: the client as the token names it, and the person it acts for.
        application,
        actedFor: isDelegated(payload, this.config.issuer) ? subject : undefined,
      },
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
    scopes_supported: advertisedScopes(config),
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
    requiredScopes: [`${config.scopePrefix}${config.scopes.read}`],
    resourceMetadataUrl: protectedResourceMetadataPaths(config).url,
  });
}
