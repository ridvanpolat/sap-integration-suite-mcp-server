/**
 * tests/transports/unreadable-requests.test.ts
 *
 * What the HTTP server can't read gets a JSON-RPC error and never a web page of Express, and the log stays one
 * line of JSON per event. The same goes for an error of the server itself.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { parseHttpConfig } from "../../src/config/http.js";
import { createLogger } from "../../src/core/logger.js";
import { createMetrics, serverMetrics } from "../../src/core/metrics.js";
import { createStreamableHttpApp } from "../../src/transports/http/streamable-app.js";

const LIMIT = 2_000;
const TOO_LARGE = `Payload Too Large: Request body must not exceed ${LIMIT} bytes`;
const UNKNOWN_FORM = "Unsupported Media Type: Unknown charset or encoding of the request body";

describe.each<[string, Record<string, string>, "serve" | "reject"]>([
  ["with sessions", {}, "serve"],
  ["without sessions", { MCP_STATELESS: "true" }, "serve"],
  ["for MCP 2026-07-28 only", {}, "reject"],
])("the HTTP server %s", (_, env, legacyProtocol) => {
  const registry = createMetrics(true);
  const lines: string[] = [];
  let server: Server;
  let port: number;

  beforeAll(async () => {
    const { app } = createStreamableHttpApp({
      http: parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true", MCP_MAX_BODY_BYTES: String(LIMIT), ...env }, 0),
      createSessionServer: () => Promise.reject(new Error("no request gets this far")),
      logger: createLogger({ level: "info", sink: (line) => lines.push(line) }),
      metrics: serverMetrics(registry),
      readiness: () => {
        throw new Error("secret-marker");
      },
      legacyProtocol,
    });
    server = await new Promise<Server>((resolve) => {
      const started = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    port = (server.address() as AddressInfo).port;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(() => {
    lines.length = 0;
    // Express prints what it answers itself.
    vi.spyOn(console, "error");
  });

  const records = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const rejected = () =>
    Number(/^mcp_http_rejections_total\{reason="body"\} (\d+)$/m.exec(registry.render())?.[1] ?? 0);

  it.each<[string, string, Record<string, string>, number, number, string]>([
    ["is too large", JSON.stringify({ x: "y".repeat(LIMIT) }), {}, 413, -32000, TOO_LARGE],
    [
      "isn't JSON",
      'secret-marker\n{"event":"audit"}',
      {},
      400,
      -32700,
      "Parse error: the request body is not valid JSON",
    ],
    ["has an unknown charset", "{}", { "content-type": "application/json; charset=x" }, 415, -32000, UNKNOWN_FORM],
    ["has an unknown encoding", "{}", { "content-encoding": "x" }, 415, -32000, UNKNOWN_FORM],
    [
      "isn't in its encoding",
      "{}",
      { "content-encoding": "gzip" },
      400,
      -32700,
      "Parse error: the request body could not be read",
    ],
  ])("refuses a body that %s", async (_, body, headers, status, code, message) => {
    const before = rejected();
    const answer = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body,
    });
    expect(answer.status).toBe(status);
    expect(await answer.json()).toEqual({ jsonrpc: "2.0", error: { code, message }, id: null });
    expect(records()).toEqual([
      {
        timestamp: expect.any(String) as string,
        level: "info",
        event: "http.rejected",
        transport: "streamable-http",
        message,
      },
    ]);
    expect(rejected()).toBe(before + 1);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("notes a client that goes away during its request", async () => {
    const socket = connect(port, "127.0.0.1");
    const head = ["POST /mcp HTTP/1.1", "Host: 127.0.0.1", "Content-Type: application/json", "Content-Length: 500"];
    socket.write(`${head.join("\r\n")}\r\n\r\n{`, () => socket.destroy());
    await vi.waitFor(() => expect(records()).toMatchObject([{ level: "info", event: "http.rejected" }]));
    expect(records()[0]?.["message"]).toBe("Parse error: the client went away before the end of the request body");
    expect(console.error).not.toHaveBeenCalled();
  });

  it("keeps the reason of its own error to the log", async () => {
    const answer = await fetch(`http://127.0.0.1:${port}/readyz`);
    expect(answer.status).toBe(500);
    const error = { code: -32603, message: "Internal server error" };
    expect(await answer.json()).toEqual({ jsonrpc: "2.0", error, id: null });
    expect(records()).toMatchObject([{ level: "error", event: "http.error", method: "GET", message: "secret-marker" }]);
    expect(console.error).not.toHaveBeenCalled();
  });
});
