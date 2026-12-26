/**
 * src/transports/http/modern.ts
 *
 * MCP 2026-07-28 over HTTP (docs/adr/0012). A request of this revision is self-contained: the
 * protocol revision, the client's name and its capabilities travel in the request's `_meta`,
 * there is no `initialize` handshake and no session, and the `Mcp-Method` and `Mcp-Name` headers
 * repeat what the body asks for. Every request is served by its own server instance, built for
 * the caller of that request, so any replica can answer it.
 *
 * Requests of the earlier revisions are not served here; `claims` tells the router to which
 * revision a request belongs.
 */

import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { createMcpHandler, isLegacyRequest } from "@modelcontextprotocol/server";
import { toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { sdkDiagnostics } from "../../core/logger.js";
import { loggedText } from "../../core/redaction.js";
import { HTTP_TRANSPORT, type BaseApp, type HttpAppOptions } from "./app-base.js";
import { jsonRpcError } from "./security.js";

/** Protocol revision served by this leg. */
export const MODERN_PROTOCOL_VERSION = "2026-07-28";

/**
 * How the SDK reports a request it refused as malformed (4xx): headers and body disagree, an
 * unsupported revision or media type, or a client of an earlier revision on a strict endpoint.
 */
const CLIENT_ERROR = /^(Rejected |Unsupported protocol version|Unsupported Media Type)/;

export interface ModernLeg {
  /**
   * True when the request is answered by this leg: it claims the 2026-07-28 revision, or it is
   * malformed in a way that revision's validation answers. With `legacyProtocol: "reject"` every
   * request is, and a client of an earlier revision gets the unsupported-protocol-version error.
   */
  claims(req: Request): Promise<boolean>;
  handle(req: Request, res: Response): Promise<void>;
  /** Aborts the exchanges in progress and closes their server instances. */
  close(): Promise<void>;
}

export function createModernLeg(
  options: HttpAppOptions,
  base: Pick<BaseApp, "logger" | "draining" | "sessionOptions">,
): ModernLeg {
  const { http } = options;
  const report = (error: Error): void => {
    const fields = {
      transport: HTTP_TRANSPORT,
      protocol: MODERN_PROTOCOL_VERSION,
      message: loggedText(error.message, 300),
    };
    // A request the protocol validation refused (answered 4xx) is the client's error, not the server's.
    if (CLIENT_ERROR.test(error.message)) {
      options.metrics?.httpRejections.inc({ reason: "protocol" });
      base.logger.info("http.rejected", fields);
    } else base.logger.warn("http.error", fields);
  };

  const handler = createMcpHandler(
    (ctx) =>
      options.createSessionServer({
        ...base.sessionOptions,
        // No transport session exists: the identifier keeps the log and correlation ids of requests apart.
        sessionId: randomUUID(),
        grantedScopes: ctx.authInfo?.scopes,
      }),
    {
      // Earlier revisions are served by the session (or stateless) wiring of the caller, or refused.
      legacy: "reject",
      logger: sdkDiagnostics(base.logger),
      onerror: report,
      maxRequestBodySize: http.maxBodyBytes,
      // An open `subscriptions/listen` stream holds a connection, as a session's event stream does.
      maxSubscriptions: http.maxSessions,
    },
  );
  const serve = toNodeHandler(handler, { onerror: report, maxRequestBodySize: http.maxBodyBytes });
  const rejectLegacy = options.legacyProtocol === "reject";

  return {
    async claims(req) {
      if (rejectLegacy) return true;
      const body: unknown = req.body;
      // Only a JSON body is parsed (express.json). Any other body is left unread for the transport
      // of the earlier revisions, which answers 415 as before; reading it here would buffer it.
      if (body === undefined) return false;
      return !(await isLegacyRequest(await toWebRequest(req, body), body, { maxRequestBodySize: http.maxBodyBytes }));
    },
    async handle(req, res) {
      if (base.draining()) {
        jsonRpcError(res, 503, -32000, "Server is shutting down", { "Retry-After": "5" });
        return;
      }
      await serve(req, res, req.body);
    },
    close: () => handler.close(),
  };
}
