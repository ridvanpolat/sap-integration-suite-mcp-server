/**
 * src/transports/http/app-base.ts
 *
 * Express application of the Streamable HTTP transport, without its MCP routes.
 * Middleware order: CORS (allowlist only) → probes (/health, /livez, /readyz)
 * → Host validation → Origin guard → RFC 9728 metadata → bearer
 * authentication → rate limit → JSON body parser (per route). Creating an app
 * without authentication and without the explicit opt-out throws (fail closed).
 */

import express, { type RequestHandler } from "express";
import type { McpServer } from "@modelcontextprotocol/server";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { assertAuthenticationConfigured, type HttpConfig } from "../../config/http.js";
import type { ScopeNames } from "../../core/access.js";
import { createLogger, type Logger } from "../../core/logger.js";
import type { ServerMetrics } from "../../core/metrics.js";
import type { Readiness } from "../metrics-server.js";
import { createBearerAuth, protectedResourceMetadata, protectedResourceMetadataPaths } from "./auth.js";
import { corsForAllowedOrigins, countRejections, createRateLimiter, hostValidation, originGuard } from "./security.js";

/** Transport name in probes, logs and metrics. */
export const HTTP_TRANSPORT = "streamable-http";

export interface SessionServerOptions {
  /** True when the session was opened with a validated bearer token. */
  readonly authenticated: boolean;
  readonly scopes?: ScopeNames;
  /** Request identifier in stateless mode, where the transport has no session id. */
  readonly sessionId?: string;
  /** Scopes of the token that opened the session (stateless: of the request); they shape the tool list. */
  readonly grantedScopes?: readonly string[];
}

export interface HttpAppOptions {
  readonly http: HttpConfig;
  /** Builds a dedicated MCP server for a new session. */
  readonly createSessionServer: (options: SessionServerOptions) => Promise<McpServer>;
  /** Token verifier override (tests); defaults to the JWT verifier for `http.auth`. */
  readonly verifier?: OAuthTokenVerifier;
  readonly logger?: Logger;
  readonly metrics?: ServerMetrics;
  /** Readiness from cached signals (default: always ready). */
  readonly readiness?: () => Readiness;
  /** Clients of the revisions before 2026-07-28: served (default) or refused (MCP_LEGACY_PROTOCOL). */
  readonly legacyProtocol?: "serve" | "reject";
}

export interface BaseApp {
  readonly app: express.Express;
  readonly logger: Logger;
  /** True while the process drains: new sessions (stateless: new requests) are refused. */
  readonly draining: () => boolean;
  /** Authentication and rate limiting, applied to every MCP endpoint. */
  readonly protect: RequestHandler[];
  readonly jsonBody: RequestHandler;
  readonly sessionOptions: SessionServerOptions;
}

export function createBaseApp(options: HttpAppOptions): BaseApp {
  const { http } = options;
  assertAuthenticationConfigured(http);

  const logger = options.logger ?? createLogger({ level: "info" });
  const reject = (reason: string) => () => options.metrics?.httpRejections.inc({ reason });
  const readinessOf = options.readiness ?? (() => "ready" as const);

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", http.trustProxy);

  // CORS headers only for allowlisted origins (other origins get none, and are refused below).
  const corsMiddleware = corsForAllowedOrigins(http.corsOrigins);
  if (corsMiddleware) app.use(corsMiddleware);

  // Public probes come first: they reveal no internal counts, domain names or configuration, and
  // must answer orchestrator probes that use the pod or container IP as Host.
  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok", transport: HTTP_TRANSPORT });
  });
  app.get("/livez", (_req, res) => {
    res.status(200).json({ status: "ok" });
  });
  app.get("/readyz", (_req, res) => {
    const status = readinessOf();
    res.status(status === "draining" ? 503 : 200).json({ status });
  });

  const host = hostValidation(http.host, http.allowedHosts);
  if (host) app.use(countRejections(host, reject("host")));
  app.use(originGuard(http.corsOrigins, reject("origin")));

  const protect: RequestHandler[] = [];
  if (http.auth) {
    const metadata = protectedResourceMetadata(http.auth);
    for (const path of protectedResourceMetadataPaths(http.auth).paths) {
      app.get(path, (_req, res) => {
        res.status(200).json(metadata);
      });
    }
    protect.push(countRejections(createBearerAuth(http.auth, options.verifier), reject("unauthorized")));
  }
  protect.push(createRateLimiter(http.rateLimitPerMinute, Date.now, reject("rate_limit")).middleware);

  return {
    app,
    logger,
    draining: () => readinessOf() === "draining",
    protect,
    jsonBody: express.json({ limit: http.maxBodyBytes }),
    sessionOptions: { authenticated: Boolean(http.auth), scopes: http.auth?.scopes },
  };
}
