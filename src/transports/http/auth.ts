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
import type { JWTPayload } from "jose";
import { requireBearerAuth } from "@modelcontextprotocol/express";
import { OAuthError, OAuthErrorCode, type AuthInfo, type OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { expandScopes } from "../../core/access.js";
import { APPROVAL_TYPE } from "../../core/approval/grant.js";
import { IssuerKeys, loadJose, type KeySet } from "../../core/issuer-keys.js";
import type { AuthConfig } from "../../config/http.js";

/** The token is missing, expired, malformed or not meant for this server: answered with 401. */
export const invalidToken = (message: string): OAuthError => new OAuthError(OAuthErrorCode.InvalidToken, message);
/** The token could not be checked (signing keys unavailable): answered with 500. */
export const verifierUnavailable = (message: string): OAuthError => new OAuthError(OAuthErrorCode.ServerError, message);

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

/**
 * Every ID in a token that stands for the program that calls, and not for a person behind it: the client,
 * the acting party (RFC 8693, also of a chain) and, unless access was delegated, the subject. An approval
 * from one of them is one that an agent gave itself (docs/adr/0021, section 5).
 */
function programIds(payload: JWTPayload, subject: string | undefined, delegated: boolean): string[] {
  const ids: unknown[] = [payload["client_id"], payload["azp"], payload["appid"], payload["cid"]];
  if (!delegated) ids.push(payload.sub, payload["oid"], subject);
  for (let act = payload["act"]; typeof act === "object" && act !== null;) {
    const { sub, client_id, act: next } = act as Record<string, unknown>;
    ids.push(sub, client_id);
    act = next;
  }
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))];
}

export class JwtAccessTokenVerifier implements OAuthTokenVerifier {
  private readonly keys: IssuerKeys;

  constructor(private readonly config: AuthConfig) {
    this.keys = new IssuerKeys(config);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    let keys: KeySet;
    try {
      keys = await this.keys.get();
    } catch {
      throw verifierUnavailable("The authorization server's signing keys are unavailable");
    }
    const { jwtVerify, errors: joseErrors } = await loadJose();
    let payload: JWTPayload;
    let typ: unknown;
    try {
      ({
        payload,
        protectedHeader: { typ },
      } = await jwtVerify(token, keys, {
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
    // One issuer may sign both. Whoever may use an approval for one change must not sign in with it.
    if (typ !== undefined && typeof typ !== "string") throw invalidToken("Invalid access token");
    if (typ?.toLowerCase().replace(/^application\//, "") === APPROVAL_TYPE) {
      throw invalidToken("An approval isn't an access token");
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
    const delegated = isDelegated(payload, this.config.issuer);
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
        actedFor: delegated ? subject : undefined,
        programIds: programIds(payload, subject, delegated),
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
