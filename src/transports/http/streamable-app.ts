/**
 * src/transports/http/streamable-app.ts
 *
 * Streamable HTTP transport (MCP 2025-11-25, implemented by the SDK):
 *   - POST   /mcp  initialize (creates a session) and JSON-RPC requests
 *   - GET    /mcp  server-to-client SSE stream of a session
 *   - DELETE /mcp  terminates a session
 *   - GET    /health
 * Sessions are bound to the authenticated subject and subject to a global cap,
 * a per-client quota and an idle timeout.
 */

import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { authSubject } from "./auth.js";
import { createBaseApp, type HttpAppOptions } from "./app-base.js";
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
    record.lastActive = Date.now();
  });
}

async function closeSession(record: SessionRecord<StreamableSession>): Promise<void> {
  await record.value.transport.close().catch(() => undefined);
  await record.value.server.close().catch(() => undefined);
}

export function createStreamableHttpApp(options: HttpAppOptions): StreamableHttpApp {
  const { http } = options;
  const { app, protect, jsonBody, sessionOptions, logger, draining } = createBaseApp("streamable-http", options);
  const sessions: SessionStore<StreamableSession> = new InMemorySessionStore();
  const metrics = options.metrics;
  const updateActive = () => metrics?.sessionsActive.set({ transport: "streamable-http" }, sessions.size());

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

  app.post("/mcp", ...protect, jsonBody, async (req: Request, res: Response): Promise<void> => {
    const sessionId = req.headers["mcp-session-id"];
    try {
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

        const server = await options.createSessionServer(sessionOptions);
        let created: SessionRecord<StreamableSession> | undefined;
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (sid: string) => {
            created = {
              id: sid,
              owner,
              subject: authSubject(req.auth),
              value: { transport, server },
              lastActive: Date.now(),
              openRequests: 0,
            };
            sessions.set(created);
            metrics?.sessionsCreated.inc({ transport: "streamable-http" });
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
        transport: "streamable-http",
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
          transport: "streamable-http",
          method: terminate ? "DELETE" : "GET",
          message: err instanceof Error ? err.message : String(err),
        });
        if (!res.headersSent)
          res.status(500).send(terminate ? "Error terminating session" : "Error establishing stream");
      }
    };

  app.get("/mcp", ...protect, streamOrTerminate(false));
  app.delete("/mcp", ...protect, streamOrTerminate(true));

  const cleanupTimer = setInterval(
    () => {
      const cutoff = Date.now() - http.sessionIdleMs;
      for (const record of [...sessions.values()]) {
        if (record.openRequests === 0 && record.lastActive < cutoff) {
          void closeSession(record);
          sessions.delete(record.id);
          metrics?.sessionsEvicted.inc({ transport: "streamable-http", reason: "idle" });
          updateActive();
        }
      }
    },
    Math.min(60_000, http.sessionIdleMs),
  ).unref();

  const close = async (): Promise<void> => {
    clearInterval(cleanupTimer);
    for (const record of [...sessions.values()]) {
      await closeSession(record);
      sessions.delete(record.id);
      metrics?.sessionsEvicted.inc({ transport: "streamable-http", reason: "shutdown" });
    }
    updateActive();
  };

  return { app, sessions, close };
}
