/**
 * src/config/http.ts
 *
 * Configuration of the Streamable HTTP transport: network exposure, inbound
 * authentication and session limits. Parsed without side effects; the entry
 * point refuses to start on invalid or insecure settings.
 */

import { z } from "zod";
import { DEFAULT_SCOPES, type ScopeNames } from "../core/access.js";
import { envBoolean, envInt, envList, formatIssues, isSecureOrLoopbackUrl, secureUrl } from "./shared.js";

const SUPPORTED_ALGORITHMS = [
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
] as const;

export interface AuthConfig {
  readonly issuer: string;
  /** Accepted `aud` values (RFC 8707 audience binding). */
  readonly audience: readonly string[];
  /** Explicit JWKS location; discovered from the issuer metadata when absent. */
  readonly jwksUri?: string;
  readonly algorithms: readonly string[];
  readonly clockToleranceSeconds: number;
  /** Canonical URL of this MCP server, published as the protected resource (RFC 9728). */
  readonly resourceUrl: string;
  readonly scopes: ScopeNames;
  /** Token claims that carry scopes: space-separated strings or string arrays (e.g. `scp`, `roles`). */
  readonly scopeClaims: readonly string[];
  /**
   * Prefix of the scope names as clients request them (Microsoft Entra: `api://<application id>/`).
   * Published in the metadata and challenges; tokens may carry the names with or without it.
   */
  readonly scopePrefix: string;
  /** Claim that identifies the caller in logs and audit records (default `sub`). */
  readonly subjectClaim: string;
  /** Client applications whose tokens are accepted; empty accepts every client of the issuer. */
  readonly allowedClients: readonly string[];
}

export interface HttpConfig {
  readonly host: string;
  readonly port: number;
  readonly allowUnauthenticated: boolean;
  readonly auth?: AuthConfig;
  readonly corsOrigins: readonly string[];
  readonly allowedHosts: readonly string[];
  readonly rateLimitPerMinute: number;
  readonly maxSessions: number;
  readonly maxSessionsPerClient: number;
  readonly sessionIdleMs: number;
  readonly maxBodyBytes: number;
  readonly trustProxy: boolean | number | string;
  readonly shutdownGraceMs: number;
  /** Serve every request without a session, so that any replica can answer it (ADR 0004). */
  readonly stateless: boolean;
}

function isOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && url.origin === value.replace(/\/$/, "");
  } catch {
    return false;
  }
}

const HttpEnvSchema = z
  .object({
    host: z.string().min(1).default("127.0.0.1"),
    port: envInt(3000, { min: 0, max: 65535 }),
    allowUnauthenticated: envBoolean(false),
    issuer: secureUrl("MCP_AUTH_ISSUER").optional(),
    audience: envList(),
    jwksUri: secureUrl("MCP_AUTH_JWKS_URI").optional(),
    algorithms: envList().pipe(z.array(z.enum(SUPPORTED_ALGORITHMS))),
    clockToleranceSeconds: envInt(30, { min: 0, max: 300 }),
    publicUrl: secureUrl("MCP_PUBLIC_URL").optional(),
    scopeRead: z.string().min(1).default(DEFAULT_SCOPES.read),
    scopeWrite: z.string().min(1).default(DEFAULT_SCOPES.write),
    scopeDestructive: z.string().min(1).default(DEFAULT_SCOPES.destructive),
    scopeClaims: envList().pipe(z.array(z.string().regex(/^[A-Za-z0-9_.:/-]+$/, "must be a claim name"))),
    // Scope characters only (RFC 6749 section 3.3): the prefixed names go into the challenge header.
    scopePrefix: z
      .string()
      .regex(/^[\x21\x23-\x5B\x5D-\x7E]*$/, "must not contain spaces, quotes or backslashes")
      .default(""),
    subjectClaim: z
      .string()
      .regex(/^[A-Za-z0-9_.:/-]+$/, "must be a claim name")
      .default("sub"),
    allowedClients: envList(),
    corsOrigins: envList().pipe(
      z.array(z.string().refine(isOrigin, "must be an origin such as https://app.example.com")),
    ),
    allowedHosts: envList(),
    rateLimitPerMinute: envInt(600, { min: 0 }),
    maxSessions: envInt(1000),
    maxSessionsPerClient: envInt(20),
    sessionIdleMs: envInt(30 * 60 * 1000, { min: 1000 }),
    maxBodyBytes: envInt(10 * 1024 * 1024, { min: 1024 }),
    trustProxy: z.string().optional(),
    shutdownGraceMs: envInt(10_000, { min: 0 }),
    stateless: envBoolean(false),
  })
  .superRefine((v, ctx) => {
    if (v.issuer && v.audience.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["audience"],
        message: "MCP_AUTH_AUDIENCE is required with MCP_AUTH_ISSUER",
      });
    }
    if (!v.issuer && v.audience.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["issuer"],
        message: "MCP_AUTH_ISSUER is required with MCP_AUTH_AUDIENCE",
      });
    }
    if (v.issuer && !v.publicUrl && !isSecureOrLoopbackUrl(v.audience[0] ?? "")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["publicUrl"],
        message: "MCP_PUBLIC_URL is required when the first MCP_AUTH_AUDIENCE value is not an https URL",
      });
    }
  });

function parseTrustProxy(value: string | undefined): boolean | number | string {
  if (value === undefined || value.trim() === "") return false;
  const v = value.trim().toLowerCase();
  if (v === "true") return true;
  if (v === "false") return false;
  if (/^\d+$/.test(v)) return Number(v);
  return value.trim();
}

/** Parses the HTTP transport configuration; `defaultPort` is for an environment without PORT and MCP_PORT. */
export function parseHttpConfig(env: Record<string, string | undefined>, defaultPort: number): HttpConfig {
  const result = HttpEnvSchema.safeParse({
    host: env["HOST"] || undefined,
    port: env["PORT"] || env["MCP_PORT"] || String(defaultPort),
    allowUnauthenticated: env["MCP_ALLOW_UNAUTHENTICATED"],
    issuer: env["MCP_AUTH_ISSUER"] || undefined,
    audience: env["MCP_AUTH_AUDIENCE"],
    jwksUri: env["MCP_AUTH_JWKS_URI"] || undefined,
    algorithms: env["MCP_AUTH_ALGORITHMS"] || "RS256,PS256,ES256",
    clockToleranceSeconds: env["MCP_AUTH_CLOCK_TOLERANCE_SECONDS"],
    publicUrl: env["MCP_PUBLIC_URL"] || undefined,
    scopeRead: env["MCP_AUTH_SCOPE_READ"] || undefined,
    scopeWrite: env["MCP_AUTH_SCOPE_WRITE"] || undefined,
    scopeDestructive: env["MCP_AUTH_SCOPE_DESTRUCTIVE"] || undefined,
    scopeClaims: env["MCP_AUTH_SCOPE_CLAIMS"] || "scope,scp",
    scopePrefix: env["MCP_AUTH_SCOPE_PREFIX"] || undefined,
    subjectClaim: env["MCP_AUTH_SUBJECT_CLAIM"] || undefined,
    allowedClients: env["MCP_AUTH_ALLOWED_CLIENTS"],
    corsOrigins: env["MCP_CORS_ORIGINS"],
    allowedHosts: env["MCP_ALLOWED_HOSTS"],
    rateLimitPerMinute: env["MCP_RATE_LIMIT_PER_MINUTE"],
    maxSessions: env["MCP_MAX_SESSIONS"],
    maxSessionsPerClient: env["MCP_MAX_SESSIONS_PER_CLIENT"],
    sessionIdleMs: env["MCP_SESSION_IDLE_MS"],
    maxBodyBytes: env["MCP_MAX_BODY_BYTES"],
    trustProxy: env["MCP_TRUST_PROXY"],
    shutdownGraceMs: env["MCP_SHUTDOWN_GRACE_MS"],
    stateless: env["MCP_STATELESS"],
  });
  if (!result.success) throw formatIssues(result.error, "HTTP transport configuration");
  const v = result.data;
  const auth: AuthConfig | undefined = v.issuer
    ? {
        issuer: v.issuer,
        audience: v.audience,
        jwksUri: v.jwksUri,
        algorithms: v.algorithms,
        clockToleranceSeconds: v.clockToleranceSeconds,
        resourceUrl: (v.publicUrl ?? v.audience[0] ?? "").replace(/\/+$/, ""),
        scopes: { read: v.scopeRead, write: v.scopeWrite, destructive: v.scopeDestructive },
        scopeClaims: v.scopeClaims,
        scopePrefix: v.scopePrefix,
        subjectClaim: v.subjectClaim,
        allowedClients: v.allowedClients,
      }
    : undefined;
  return Object.freeze({
    host: v.host,
    port: v.port,
    allowUnauthenticated: v.allowUnauthenticated,
    auth,
    corsOrigins: v.corsOrigins.map((o) => o.replace(/\/$/, "")),
    allowedHosts: v.allowedHosts,
    rateLimitPerMinute: v.rateLimitPerMinute,
    maxSessions: v.maxSessions,
    maxSessionsPerClient: v.maxSessionsPerClient,
    sessionIdleMs: v.sessionIdleMs,
    maxBodyBytes: v.maxBodyBytes,
    trustProxy: parseTrustProxy(v.trustProxy),
    shutdownGraceMs: v.shutdownGraceMs,
    stateless: v.stateless,
  });
}

/** Fail-closed rule: the server needs inbound authentication unless explicitly opted out. */
export function assertAuthenticationConfigured(config: HttpConfig): void {
  if (!config.auth && !config.allowUnauthenticated) {
    throw new Error(
      "Refusing to start without inbound authentication. Configure MCP_AUTH_ISSUER and MCP_AUTH_AUDIENCE " +
        "(OAuth 2.0 bearer tokens), or set MCP_ALLOW_UNAUTHENTICATED=true to accept the risk of exposing every " +
        // Whoever updates a client that starts the server as its child process ends up here.
        "tool under the server's SAP identity. Clients connect over HTTP: since 4.0.0 no client can start this " +
        "server over STDIO.",
    );
  }
}
