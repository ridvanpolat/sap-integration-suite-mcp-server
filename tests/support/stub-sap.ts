/**
 * tests/support/stub-sap.ts
 *
 * Local stub of an SAP service for fault-injection and transport smoke tests.
 * Listens on 127.0.0.1 only. Built-in endpoints:
 *   - POST /oauth/token            OAuth2 client-credentials token
 *   - any request with X-CSRF-Token: Fetch  CSRF handshake (token + cookie)
 * Every other request is answered by a programmable route behaviour, falling
 * back to an empty OData v2 collection.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type StubBehavior =
  | { kind: "json"; status?: number; body: unknown; headers?: Record<string, string> }
  | { kind: "text"; status: number; body?: string; headers?: Record<string, string> }
  /** Status with a Retry-After header (seconds). */
  | { kind: "retryAfter"; status: 429 | 503; seconds: number }
  /** Sends headers, then never finishes the body. */
  | { kind: "stallBody"; headers?: Record<string, string> }
  /** Waits before sending headers. */
  | { kind: "slowHeaders"; delayMs: number; then?: StubBehavior }
  | { kind: "malformedJson" }
  /** Sends a JSON body of roughly `bytes` bytes. */
  | { kind: "oversized"; bytes: number; contentLength?: boolean }
  /** Destroys the socket without a response. */
  | { kind: "reset" };

export interface StubRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

interface Route {
  method: string;
  path: string;
  /** Behaviours consumed one per request; the last one repeats. */
  steps: StubBehavior[];
}

export interface StubSap {
  url: string;
  requests: StubRequest[];
  /** Number of token requests served. */
  tokenRequests: () => number;
  /** Requests whose connection closed before the response finished (client aborts). */
  abortedRequests: () => number;
  /** Programs a route; each call replaces earlier behaviour for method+path. */
  route: (method: string, path: string, ...steps: StubBehavior[]) => void;
  /** Overrides the token endpoint (e.g. to fail or stall). */
  tokenBehavior: (...steps: StubBehavior[]) => void;
  reset: () => void;
  close: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

function respond(res: ServerResponse, behavior: StubBehavior, openSockets: Set<ServerResponse>): void {
  switch (behavior.kind) {
    case "json": {
      res.writeHead(behavior.status ?? 200, { "content-type": "application/json", ...behavior.headers });
      res.end(JSON.stringify(behavior.body));
      return;
    }
    case "text": {
      res.writeHead(behavior.status, { "content-type": "text/plain", ...behavior.headers });
      res.end(behavior.body ?? "");
      return;
    }
    case "retryAfter": {
      res.writeHead(behavior.status, { "content-type": "application/json", "retry-after": String(behavior.seconds) });
      res.end(JSON.stringify({ error: { message: "Too many requests" } }));
      return;
    }
    case "stallBody": {
      res.writeHead(200, { "content-type": "application/json", ...behavior.headers });
      res.write('{"d":{"results":[');
      openSockets.add(res);
      return;
    }
    case "slowHeaders": {
      const timer = setTimeout(
        () => respond(res, behavior.then ?? { kind: "json", body: { d: { results: [] } } }, openSockets),
        behavior.delayMs,
      );
      res.on("close", () => clearTimeout(timer));
      openSockets.add(res);
      return;
    }
    case "malformedJson": {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"d":{"results":[{"Id":"broken"');
      return;
    }
    case "oversized": {
      const item = JSON.stringify({ Id: "x".repeat(64) });
      const count = Math.max(1, Math.floor(behavior.bytes / (item.length + 1)));
      const body = `{"d":{"results":[${new Array(count).fill(item).join(",")}]}}`;
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (behavior.contentLength !== false) headers["content-length"] = String(Buffer.byteLength(body));
      res.writeHead(200, headers);
      res.end(body);
      return;
    }
    case "reset": {
      res.socket?.destroy();
      return;
    }
  }
}

export async function startStubSap(): Promise<StubSap> {
  const routes = new Map<string, Route>();
  const requests: StubRequest[] = [];
  const openSockets = new Set<ServerResponse>();
  let tokenSteps: StubBehavior[] = [];
  let tokenCount = 0;
  let aborted = 0;

  const next = (steps: StubBehavior[]): StubBehavior | undefined => (steps.length > 1 ? steps.shift() : steps[0]);

  const server: Server = createServer((req, res) => {
    res.on("close", () => {
      if (!res.writableFinished) aborted++;
    });
    void (async () => {
      const body = await readBody(req);
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = (req.method ?? "GET").toUpperCase();
      requests.push({ method, path: `${url.pathname}${url.search}`, headers: req.headers, body });

      if (method === "POST" && url.pathname.endsWith("/oauth/token")) {
        tokenCount++;
        const custom = next(tokenSteps);
        if (custom) return respond(res, custom, openSockets);
        return respond(
          res,
          { kind: "json", body: { access_token: `stub-token-${tokenCount}`, token_type: "bearer", expires_in: 3600 } },
          openSockets,
        );
      }

      const csrf = req.headers["x-csrf-token"];
      if (typeof csrf === "string" && csrf.toLowerCase() === "fetch") {
        res.writeHead(200, {
          "x-csrf-token": "stub-csrf-token",
          "set-cookie": "JSESSIONID=stub-session; Path=/; HttpOnly; Secure",
        });
        res.end();
        return;
      }

      const route = routes.get(`${method} ${url.pathname}`) ?? routes.get(`* ${url.pathname}`);
      const behavior = route ? next(route.steps) : undefined;
      respond(res, behavior ?? { kind: "json", body: { d: { results: [] } } }, openSockets);
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    tokenRequests: () => tokenCount,
    abortedRequests: () => aborted,
    route: (method, path, ...steps) => {
      routes.set(`${method.toUpperCase()} ${path}`, { method, path, steps: [...steps] });
    },
    tokenBehavior: (...steps) => {
      tokenSteps = [...steps];
    },
    reset: () => {
      routes.clear();
      requests.length = 0;
      tokenSteps = [];
      tokenCount = 0;
      aborted = 0;
    },
    close: async () => {
      for (const res of openSockets) res.socket?.destroy();
      openSockets.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
