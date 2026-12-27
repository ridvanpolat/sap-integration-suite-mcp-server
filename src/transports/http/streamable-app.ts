/**
 * src/transports/http/streamable-app.ts
 *
 * Streamable HTTP transport, implemented by the SDK. One endpoint serves two protocol eras
 * (docs/adr/0012):
 *
 * MCP 2026-07-28: POST /mcp only. Every request is self-contained and is served by its own
 * server instance (./modern.ts); there are no sessions.
 *
 * MCP 2025-11-25 and earlier, for clients that open with `initialize`:
 *   - POST   /mcp  initialize (creates a session) and JSON-RPC requests
 *   - GET    /mcp  server-to-client SSE stream of a session
 *   - DELETE /mcp  terminates a session
 * Sessions are bound to the authenticated subject and subject to a global cap,
 * a per-client quota and an idle timeout.
 *
 * Stateless mode (MCP_STATELESS=true, docs/adr/0004): requests of the earlier revisions are
 * served like those of 2026-07-28, each by its own server and transport without a session id, so
 * any replica can answer any request; GET and DELETE answer 405. The same holds when the
 * earlier revisions are refused (MCP_LEGACY_PROTOCOL=reject).
 */

import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { isInitializeRequest, type McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport as StreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { authSubject } from "./auth.js";
import { createBaseApp, HTTP_TRANSPORT, type HttpAppOptions } from "./app-base.js";
import { createModernLeg } from "./modern.js";
import { clientKey, jsonRpcError } from "./security.js";
import { InMemorySessionStore, type SessionRecord, type SessionStore } from "./session-store.js";

export interface StreamableSession {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

export interface StreamableHttpApp {
  app: ReturnType<typeof createBaseApp>["app"];
  sessions: SessionStore<StreamableSession>;
  close: () => Promise<void>;
}

function trackResponse(record: SessionRecord<StreamableSession>, res: Response): void {
  if (!res.socket || res.destroyed) return;
  record.openRequests++;
  res.on("close", () => {
    record.openRequests--;
    record.lastActive = performance.now();
  });
}

async function closeServer(value: StreamableSession): Promise<void> {
  await value.transport.close().catch(() => undefined);
  await value.server.close().catch(() => undefined);
}

const closeSession = (record: SessionRecord<StreamableSession>): Promise<void> => closeServer(record.value);

export function createStreamableHttpApp(options: HttpAppOptions): StreamableHttpApp {
  const { http } = options;
  const base = createBaseApp(options);
  const { app, protect, jsonBody, onError, sessionOptions, logger, draining } = base;
  const modern = createModernLeg(options, base);
  const sessions: SessionStore<StreamableSession> = new InMemorySessionStore();
  const metrics = options.metrics;
  const updateActive = () => metrics?.sessionsActive.set({ transport: HTTP_TRANSPORT }, sessions.size());

  /** Looks up a session; a session owned by another subject is reported as missing. */
  const findSession = (req: Request): SessionRecord<StreamableSession> | undefined => {
    const id = req.headers["mcp-session-id"];
    if (typeof id !== "string") return undefined;
    const record = sessions.get(id);
    if (!record) return undefined;
    if (http.auth && record.subject !== authSubject(req.auth)) return undefined;
    return record;
  };

  const notFound = (res: Response) => jsonRpcError(res, 404, -32001, "Session not found");

  if (http.stateless || options.legacyProtocol === "reject") {
    // Servers of the requests in progress; closed when their response ends, or at shutdown.
    const open = new Set<StreamableSession>();

    app.post("/mcp", ...protect, ...jsonBody, async (req: Request, res: Response): Promise<void> => {
      try {
        if (await modern.claims(req)) {
          await modern.handle(req, res);
          return;
        }
        if (draining()) {
          jsonRpcError(res, 503, -32000, "Server is shutting down", { "Retry-After": "5" });
          return;
        }
        const server = await options.createSessionServer({
          ...sessionOptions,
          sessionId: randomUUID(),
          grantedScopes: req.auth?.scopes,
        });
        const value: StreamableSession = {
          server,
          transport: new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }),
        };
        open.add(value);
        res.on("close", () => {
          open.delete(value);
          void closeServer(value);
        });
        await server.connect(value.transport);
        await value.transport.handleRequest(req, res, req.body);
      } catch (err: unknown) {
        logger.error("http.error", {
          transport: HTTP_TRANSPORT,
          method: "POST",
          message: err instanceof Error ? err.message : String(err),
        });
        if (!res.headersSent) jsonRpcError(res, 500, -32603, "Internal server error");
      }
    });

    // Without sessions there is no event stream to open and no session to terminate.
    const methodNotAllowed = (_req: Request, res: Response): void => {
      jsonRpcError(res, 405, -32000, "Method not allowed: the server runs without sessions", { Allow: "POST" });
    };
    app.get("/mcp", ...protect, methodNotAllowed);
    app.delete("/mcp", ...protect, methodNotAllowed);
    app.use(onError);

    const close = async (): Promise<void> => {
      const values = [...open];
      open.clear();
      await Promise.all([...values.map(closeServer), modern.close()]);
    };
    return { app, sessions, close };
  }

  app.post("/mcp", ...protect, ...jsonBody, async (req: Request, res: Response): Promise<void> => {
    const sessionId = req.headers["mcp-session-id"];
    try {
      if (await modern.claims(req)) {
        await modern.handle(req, res);
        return;
      }
      const existing = findSession(req);
      if (existing) {
        trackResponse(existing, res);
        await existing.value.transport.handleRequest(req, res, req.body);
        return;
      }

      if (sessionId === undefined && isInitializeRequest(req.body)) {
        if (draining()) {
          jsonRpcError(res, 503, -32000, "Server is shutting down", { "Retry-After": "5" });
          return;
        }
        if (sessions.size() >= http.maxSessions) {
          metrics?.httpRejections.inc({ reason: "session_cap" });
          jsonRpcError(res, 503, -32000, "Too many open sessions");
          return;
        }
        const owner = clientKey(req);
        if (sessions.countByOwner(owner) >= http.maxSessionsPerClient) {
          metrics?.httpRejections.inc({ reason: "session_quota" });
          jsonRpcError(res, 429, -32000, "Too many open sessions for this client", { "Retry-After": "60" });
          return;
        }

        const server = await options.createSessionServer({ ...sessionOptions, grantedScopes: req.auth?.scopes });
        // The transport keeps its functions as long as the session lives; they must not keep the request with them.
        const subject = authSubject(req.auth);
        let created: SessionRecord<StreamableSession> | undefined;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid: string) => {
            created = {
              id: sid,
              owner,
              subject,
              value: { transport, server },
              lastActive: performance.now(),
              openRequests: 0,
            };
            sessions.set(created);
            metrics?.sessionsCreated.inc({ transport: HTTP_TRANSPORT });
            updateActive();
          },
        });
        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid) sessions.delete(sid);
          updateActive();
          server.close().catch(() => undefined);
        };

        await server.connect(transport);
        if (created) trackResponse(created, res);
        await transport.handleRequest(req, res, req.body);
        return;
      }

      if (sessionId !== undefined) {
        notFound(res);
        return;
      }
      jsonRpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
    } catch (err: unknown) {
      logger.error("http.error", {
        transport: HTTP_TRANSPORT,
        method: "POST",
        message: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) jsonRpcError(res, 500, -32603, "Internal server error");
    }
  });

  const streamOrTerminate =
    (terminate: boolean) =>
    async (req: Request, res: Response): Promise<void> => {
      if (typeof req.headers["mcp-session-id"] !== "string") {
        res.status(400).send("Missing mcp-session-id header");
        return;
      }
      const record = findSession(req);
      if (!record) {
        notFound(res);
        return;
      }
      try {
        trackResponse(record, res);
        await record.value.transport.handleRequest(req, res);
        if (terminate) {
          await closeSession(record);
          sessions.delete(record.id);
          updateActive();
        }
      } catch (err: unknown) {
        logger.error("http.error", {
          transport: HTTP_TRANSPORT,
          method: terminate ? "DELETE" : "GET",
          message: err instanceof Error ? err.message : String(err),
        });
        if (!res.headersSent)
          res.status(500).send(terminate ? "Error terminating session" : "Error establishing stream");
      }
    };

  app.get("/mcp", ...protect, streamOrTerminate(false));
  app.delete("/mcp", ...protect, streamOrTerminate(true));
  app.use(onError);

  const cleanupTimer = setInterval(
    () => {
      const cutoff = performance.now() - http.sessionIdleMs;
      for (const record of [...sessions.values()]) {
        if (record.openRequests === 0 && record.lastActive < cutoff) {
          void closeSession(record);
          sessions.delete(record.id);
          metrics?.sessionsEvicted.inc({ transport: HTTP_TRANSPORT, reason: "idle" });
          updateActive();
        }
      }
    },
    Math.min(60_000, http.sessionIdleMs),
  ).unref();

  const close = async (): Promise<void> => {
    clearInterval(cleanupTimer);
    await modern.close();
    for (const record of [...sessions.values()]) {
      await closeSession(record);
      sessions.delete(record.id);
      metrics?.sessionsEvicted.inc({ transport: HTTP_TRANSPORT, reason: "shutdown" });
    }
    updateActive();
  };

  return { app, sessions, close };
}
