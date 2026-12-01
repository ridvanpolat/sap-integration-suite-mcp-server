/**
 * src/transports/http/sse-app.ts
 *
 * HTTP+SSE transport (deprecated by MCP since 2025-03-26; see docs/adr/0010):
 *   - GET  /sse (alias /mcp)        opens the event stream of a new session
 *   - POST /messages (alias /message) JSON-RPC requests for a session
 *   - GET  /health
 */

import type { Request, Response } from "express";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { authSubject } from "./auth.js";
import { createBaseApp, type HttpAppOptions } from "./app-base.js";
import { clientKey, jsonRpcError } from "./security.js";
import { InMemorySessionStore, type SessionStore } from "./session-store.js";

export interface SseSession {
  transport: SSEServerTransport;
  server: McpServer;
}

export interface SseApp {
  app: ReturnType<typeof createBaseApp>["app"];
  sessions: SessionStore<SseSession>;
  close: () => Promise<void>;
}

export function createSseApp(options: HttpAppOptions): SseApp {
  const { http } = options;
  const { app, protect, jsonBody, sessionOptions, logger, draining } = createBaseApp("sse", options);
  const sessions: SessionStore<SseSession> = new InMemorySessionStore();
  const metrics = options.metrics;
  const updateActive = () => metrics?.sessionsActive.set({ transport: "sse" }, sessions.size());

  const handleSseConnection = async (req: Request, res: Response): Promise<void> => {
    try {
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

      const transport = new SSEServerTransport("/messages", res);
      const sessionId = transport.sessionId;
      const server = await options.createSessionServer(sessionOptions);
      sessions.set({
        id: sessionId,
        owner,
        subject: authSubject(req.auth),
        value: { transport, server },
        lastActive: Date.now(),
        openRequests: 1,
      });
      metrics?.sessionsCreated.inc({ transport: "sse" });
      updateActive();

      transport.onclose = () => {
        sessions.delete(sessionId);
        updateActive();
        server.close().catch(() => undefined);
      };

      await server.connect(transport);
    } catch (err: unknown) {
      logger.error("http.error", {
        transport: "sse",
        method: "GET",
        message: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) res.status(500).send("Failed to establish SSE connection");
    }
  };

  app.get("/sse", ...protect, handleSseConnection);
  app.get("/mcp", ...protect, handleSseConnection);

  const handlePostMessage = async (req: Request, res: Response): Promise<void> => {
    const queryId = typeof req.query["sessionId"] === "string" ? req.query["sessionId"] : undefined;
    const headerId = typeof req.headers["mcp-session-id"] === "string" ? req.headers["mcp-session-id"] : undefined;
    const sessionId = queryId || headerId;

    if (!sessionId) {
      res.status(400).send("Missing sessionId parameter");
      return;
    }

    const session = sessions.get(sessionId);
    if (!session || (http.auth && session.subject !== authSubject(req.auth))) {
      res.status(404).send("Session not found");
      return;
    }

    try {
      session.lastActive = Date.now();
      await session.value.transport.handlePostMessage(req, res, req.body);
    } catch (err: unknown) {
      logger.error("http.error", {
        transport: "sse",
        method: "POST",
        message: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) res.status(500).send("Error handling message");
    }
  };

  app.post("/messages", ...protect, jsonBody, handlePostMessage);
  app.post("/message", ...protect, jsonBody, handlePostMessage);

  const close = async (): Promise<void> => {
    for (const record of [...sessions.values()]) {
      await record.value.transport.close().catch(() => undefined);
      await record.value.server.close().catch(() => undefined);
      sessions.delete(record.id);
      metrics?.sessionsEvicted.inc({ transport: "sse", reason: "shutdown" });
    }
    updateActive();
  };

  return { app, sessions, close };
}
