/**
 * tests/transports/unreadable-requests.test.ts
 *
 * What the HTTP server can't read gets a JSON-RPC error and never a web page of Express, and the log stays one
 * line of JSON per event. The same goes for an error of the server itself.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { parseHttpConfig } from "../../src/config/http.js";
import { createLogger } from "../../src/core/logger.js";
import { createMetrics, serverMetrics } from "../../src/core/metrics.js";
import { createBaseApp } from "../../src/transports/http/app-base.js";
import { createStreamableHttpApp } from "../../src/transports/http/streamable-app.js";

const LIMIT = 100_000;
const TOO_LARGE = `Payload Too Large: Request body must not exceed ${LIMIT} bytes`;
const TOO_MANY = "Payload Too Large: Request must not have more than 10000 values besides the arguments of its calls";
const UNKNOWN_FORM = "Unsupported Media Type: Unknown charset or encoding of the request body";
/** JSON for the MCP SDK, which trims it as JavaScript does, but not for the parser of Express. */
const JSON_WITH_SPACE = { "content-type": "application/json\u00a0" };

/** A message that opens a session. It has nine values, itself included, besides those in the two objects. */
const opening = (experimental: object, clientInfo: object = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: { experimental }, clientInfo },
});
const calling = (params: object) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
const lists = (count: number) => Array.from({ length: count }, () => []);

// As in the image. With the value of Vitest, Express would print nothing.
beforeAll(() => vi.stubEnv("NODE_ENV", "production"));
afterAll(() => vi.unstubAllEnvs());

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
    ["has too many values", JSON.stringify(opening({ x: lists(10_000) })), {}, 413, -32000, TOO_MANY],
    [
      "has too many of them in all",
      JSON.stringify(Array(3).fill(opening({ x: lists(4_000) }))),
      {},
      413,
      -32000,
      TOO_MANY,
    ],
    [
      "isn't JSON",
      'secret-marker\n{"event":"audit"}',
      {},
      400,
      -32700,
      "Parse error: the request body is not a valid JSON object",
    ],
    [
      "is too large, with a no-break space after its type",
      JSON.stringify({ x: "y".repeat(LIMIT) }),
      JSON_WITH_SPACE,
      413,
      -32000,
      TOO_LARGE,
    ],
    [
      "has too many values, with a no-break space after its type",
      JSON.stringify(opening({ x: lists(10_000) })),
      JSON_WITH_SPACE,
      413,
      -32000,
      TOO_MANY,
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

  it.each<[string, object, boolean]>([
    ["with as many as are allowed", opening({ x: lists(9_990) }), false],
    ["with one more", opening({ x: lists(9_991) }), true],
    ["with one more in the answer of a client", { jsonrpc: "2.0", id: 1, result: { x: lists(9_996) } }, true],
    ["with too many in its _meta", calling({ _meta: { x: lists(10_000) }, arguments: {} }), true],
    ["with a long text", opening({}, { icons: [{ src: `data:image/png;base64,${"A".repeat(90_000)}` }] }), false],
    ["with a call's many arguments", calling({ arguments: { x: lists(30_000) } }), false],
    ["with two calls' many arguments", [1, 2].map(() => calling({ arguments: { x: lists(15_000) } })), false],
    ["with many arguments of another method", { ...opening({}), params: { arguments: { x: lists(10_000) } } }, true],
    ["with null in a batch", [null, calling({ arguments: {} })], false],
    ["with null as its params", { ...calling({}), params: null }, false],
  ])("looks at the values of a request %s", async (_, message, refused) => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
    const body = JSON.stringify(message);
    const answer = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers, body });
    expect(answer.status === 413).toBe(refused);
    // What isn't refused goes on, to a server that isn't there in this test.
    const messages = records().flatMap(({ message }) => (message === "secret-marker" ? [] : [message]));
    expect(messages).toEqual(refused ? [TOO_MANY] : []);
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

describe("an error that no handler expects", () => {
  const lines: string[] = [];
  let server: Server;
  let address: string;

  beforeAll(async () => {
    const { app, onError } = createBaseApp({
      http: parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true" }, 0),
      createSessionServer: () => Promise.reject(new Error("no request gets this far")),
      logger: createLogger({ level: "info", sink: (line) => lines.push(line) }),
    });
    app.get("/begun", (_req, res) => {
      res.write("a part of the answer");
      throw new Error("secret-marker");
    });
    app.get("/status", (req) => {
      throw Object.assign(new Error("secret-marker"), { status: JSON.parse(req.query["is"] as string) as unknown });
    });
    app.use(onError);
    server = await new Promise<Server>((resolve) => {
      const started = app.listen(0, "127.0.0.1", () => resolve(started));
    });
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(() => {
    lines.length = 0;
    vi.spyOn(console, "error");
  });

  afterEach(() => {
    const line = { level: "error", event: "http.error", message: "secret-marker" };
    expect(lines.map((written) => JSON.parse(written) as unknown)).toMatchObject([line]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("ends an answer that has begun", async () => {
    await expect(fetch(`${address}/begun`).then((answer) => answer.text())).rejects.toThrow();
  });

  it.each([
    ["200", 500],
    ["399", 500],
    ["599", 599],
    ["600", 500],
    ["1000", 500],
    ['"400"', 500],
    ["null", 500],
  ])("is an error of the server if its status is %s", async (status, expected) => {
    const answer = await fetch(`${address}/status?is=${status}`);
    expect(answer.status).toBe(expected);
    const error = { code: -32603, message: "Internal server error" };
    expect(await answer.json()).toEqual({ jsonrpc: "2.0", error, id: null });
  });
});
