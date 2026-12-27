/**
 * tests/core/streamable-http.test.ts
 *
 * Unit tests for the Streamable HTTP transport application (src/transports/http/streamable-app.ts).
 */

import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer as createHttpServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createStreamableHttpApp } from "../../src/transports/http/streamable-app.js";
import { parseHttpConfig } from "../../src/config/http.js";
import { createServer } from "../../src/app.js";

describe("Streamable HTTP Transport (src/transports/http/streamable-app.ts)", () => {
  let server: Server;
  let baseUrl: string;
  let closeApp: () => Promise<void>;

  beforeAll(async () => {
    const { app, close } = createStreamableHttpApp({
      http: parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true" }, 0),
      createSessionServer: () => createServer(),
    });
    closeApp = close;
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => {
        const addr = server.address();
        if (typeof addr === "object" && addr) {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterAll(async () => {
    await closeApp();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  });

  it("responds to /health endpoint with transport status", async () => {
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);

    const json = (await res.json()) as { error: { message: string } };
    // O2: the public health endpoint no longer reveals internal counts.
    expect(json).toEqual({
      status: "ok",
      transport: "streamable-http",
    });
  });

  it("returns 400 when POST /mcp has no session ID and is not initialize request", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(res.status).toBe(400);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain("No valid session ID provided");
  });

  it("returns 404 when POST /mcp has non-existent mcp-session-id", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "mcp-session-id": "unknown-session-id",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });

    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain("Session not found");
  });

  it("returns 400 when GET /mcp is missing mcp-session-id header", async () => {
    const res = await fetch(`${baseUrl}/mcp`);
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("Missing mcp-session-id header");
  });

  it("returns 404 when GET /mcp has non-existent mcp-session-id header", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      headers: { "mcp-session-id": "unknown-session-id" },
    });
    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain("Session not found");
  });

  it("returns 400 when DELETE /mcp is missing mcp-session-id header", async () => {
    const res = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text).toContain("Missing mcp-session-id header");
  });

  it("returns 404 when DELETE /mcp has non-existent mcp-session-id header", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: "DELETE",
      headers: { "mcp-session-id": "unknown-session-id" },
    });
    expect(res.status).toBe(404);
    const json = (await res.json()) as { error: { message: string } };
    expect(json.error.message).toContain("Session not found");
  });

  it("keeps nothing of the request that opened a session for as long as the session lives", async () => {
    setFlagsFromString("--expose-gc");
    const gc = runInNewContext("gc") as () => void;
    const { app, sessions, close } = createStreamableHttpApp({
      http: parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true" }, 0),
      createSessionServer: () => createServer(),
    });
    let opening: WeakRef<IncomingMessage> | undefined;
    const outer = createHttpServer((req, res) => {
      opening ??= new WeakRef(req);
      app(req, res);
    });
    await new Promise<void>((resolve) => outer.listen(0, "127.0.0.1", resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${(outer.address() as AddressInfo).port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "1" } },
        }),
      });
      expect(res.status).toBe(200);
      await res.text();
      expect(sessions.size()).toBe(1);
      outer.closeAllConnections();
      // The connection takes a moment to close, and a reference that was looked at lasts until the next task.
      await vi.waitFor(
        () => {
          gc();
          expect(opening?.deref()).toBeUndefined();
        },
        { timeout: 3_000, interval: 50 },
      );
    } finally {
      await close();
      await new Promise((resolve) => outer.close(resolve));
    }
  });
});
