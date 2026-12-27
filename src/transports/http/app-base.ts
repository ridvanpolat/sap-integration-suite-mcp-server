/**
 * src/transports/http/app-base.ts
 *
 * Express application of the Streamable HTTP transport, without its MCP routes.
 * Middleware order: CORS (allowlist only) → probes (/health, /livez, /readyz)
 * → Host validation → Origin guard → RFC 9728 metadata → bearer
 * authentication → rate limit → JSON body parser and the limit for its values
 * (per route) → answers to errors. Creating an app without authentication and
 * without the explicit opt-out throws (fail closed).
 */

import express, { type ErrorRequestHandler, type RequestHandler } from "express";
import { isJsonContentType, type McpServer } from "@modelcontextprotocol/server";
import type { OAuthTokenVerifier } from "@modelcontextprotocol/server";
import { assertAuthenticationConfigured, type HttpConfig } from "../../config/http.js";
import type { ScopeNames } from "../../core/access.js";
import { createLogger, type Logger } from "../../core/logger.js";
import type { ServerMetrics } from "../../core/metrics.js";
import { hasMoreValues } from "../../core/schema.js";
import type { Readiness } from "../metrics-server.js";
import { createBearerAuth, protectedResourceMetadata, protectedResourceMetadataPaths } from "./auth.js";
import {
  corsForAllowedOrigins,
  countRejections,
  createRateLimiter,
  hostValidation,
  jsonRpcError,
  originGuard,
} from "./security.js";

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
  /** Reads the body of a request, within its limits. */
  readonly jsonBody: RequestHandler[];
  /** Has to be the last one of the app. */
  readonly onError: ErrorRequestHandler;
  readonly sessionOptions: SessionServerOptions;
}

/**
 * More values than any client sends besides the arguments of a call: its name, its capabilities, a trace. The MCP SDK
 * checks each of them, which takes time and memory. The arguments are checked by their tool.
 */
const MAX_VALUES = 10_000;
const TOO_MANY_VALUES = "values.too.many";

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

/** Only the arguments of a call are checked by somebody else, by its tool. */
function withoutArguments(message: unknown): unknown {
  if (!isObject(message) || message["method"] !== "tools/call" || !isObject(message["params"])) return message;
  const { arguments: _arguments, ...params } = message["params"];
  return { ...message, params };
}

/** Comes after the parser and ends in `onError`, like a body that is too large. */
const limitValues: RequestHandler = (req, _res, next) => {
  const messages: unknown[] = Array.isArray(req.body) ? req.body : [req.body];
  if (!hasMoreValues(messages.map(withoutArguments), MAX_VALUES)) next();
  else next(Object.assign(new Error("too many values"), { status: 413, type: TOO_MANY_VALUES }));
};

/** Why the body of a request can't be read. The codes, and the words before the colon, are those of the MCP SDK. */
function whyUnreadable(status: number, type: unknown, maxBytes: number): readonly [code: number, message: string] {
  if (type === TOO_MANY_VALUES) {
    const limit = `Request must not have more than ${MAX_VALUES} values besides the arguments of its calls`;
    return [-32000, `Payload Too Large: ${limit}`];
  }
  if (status === 413) return [-32000, `Payload Too Large: Request body must not exceed ${maxBytes} bytes`];
  if (status === 415) return [-32000, "Unsupported Media Type: Unknown charset or encoding of the request body"];
  if (type === "entity.parse.failed") return [-32700, "Parse error: the request body is not a valid JSON object"];
  if (type === "request.aborted")
    return [-32700, "Parse error: the client went away before the end of the request body"];
  return [-32700, "Parse error: the request body could not be read"];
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
  protect.push(createRateLimiter(http.rateLimitPerMinute, reject("rate_limit")).middleware);

  // Express would answer with a web page, which shows the stack outside of production, and print the error over
  // many lines into a log in which every line is JSON.
  const onError: ErrorRequestHandler = (error: unknown, req, res, _next) => {
    const { status: given, type } = (error instanceof Error ? error : {}) as { status?: unknown; type?: unknown };
    const status = typeof given === "number" && given >= 400 && given <= 599 ? given : 500;
    let answer: readonly [code: number, message: string] = [-32603, "Internal server error"];
    if (status < 500) {
      answer = whyUnreadable(status, type, http.maxBodyBytes);
      reject("body")();
      logger.info("http.rejected", { transport: HTTP_TRANSPORT, message: answer[1] });
    } else {
      const message = error instanceof Error ? error.message : String(error);
      logger.error("http.error", { transport: HTTP_TRANSPORT, method: req.method, message });
    }
    // A client that has a part of the answer already sees from the end of its connection that the rest is missing.
    if (res.headersSent) res.destroy();
    else jsonRpcError(res, status, ...answer);
  };

  return {
    app,
    logger,
    draining: () => readinessOf() === "draining",
    protect,
    // Every body that the MCP SDK takes for JSON: the SDK would read any other one itself, without these limits.
    jsonBody: [
      express.json({ limit: http.maxBodyBytes, type: (req) => isJsonContentType(req.headers["content-type"]) }),
      limitValues,
    ],
    onError,
    sessionOptions: { authenticated: Boolean(http.auth), scopes: http.auth?.scopes },
  };
}
