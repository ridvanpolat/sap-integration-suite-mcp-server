/**
 * tests/resilience/csrf-state.test.ts
 *
 * R6: CSRF invalidation is scoped to the failing token, failed
 * handshakes are never cached, the GET fallback after a HEAD timeout gets a
 * fresh deadline, and bodies that are not needed are cancelled.
 */

import { describe, it, expect } from "vitest";
import { CsrfManager } from "../../src/core/http/csrf.js";
import { createApiClient } from "../../src/core/apiClient.js";

interface FakeCall {
  method: string;
  url: string;
  csrf?: string;
}

/** Response whose body stream reports cancellation. */
function trackedResponse(status: number, headers: Record<string, string>, cancelled: { count: number }): Response {
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode("{}"));
    },
    cancel() {
      cancelled.count++;
    },
  });
  return new Response(stream, { status, headers });
}

function abortable(signal: AbortSignal | undefined, delayMs: number, make: () => Response): Promise<Response> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(make()), delayMs);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      reject(new DOMException("aborted", "AbortError"));
    });
  });
}

describe("R6: CSRF state handling", () => {
  it("invalidates only the token that failed", async () => {
    let n = 0;
    const manager = new CsrfManager({
      url: "https://sap.example.test/",
      timeoutMs: 1_000,
      authorization: () => Promise.resolve(undefined),
      fetchImpl: () => Promise.resolve(new Response(null, { headers: { "x-csrf-token": `token-${++n}` } })),
    });
    const first = await manager.get();
    expect(first.token).toBe("token-1");
    manager.invalidate("some-older-token");
    expect((await manager.get()).token).toBe("token-1");
    manager.invalidate("token-1");
    expect((await manager.get()).token).toBe("token-2");
  });

  it("never caches a failed handshake", async () => {
    let n = 0;
    const manager = new CsrfManager({
      url: "https://sap.example.test/",
      timeoutMs: 1_000,
      authorization: () => Promise.resolve(undefined),
      fetchImpl: () =>
        Promise.resolve(
          ++n === 1 ? new Response(null, { status: 200 }) : new Response(null, { headers: { "x-csrf-token": "ok" } }),
        ),
    });
    await expect(manager.get()).rejects.toThrow(/did not return an X-CSRF-Token/);
    expect((await manager.get()).token).toBe("ok");
  });

  it("shares one in-flight handshake between concurrent callers", async () => {
    let calls = 0;
    const manager = new CsrfManager({
      url: "https://sap.example.test/",
      timeoutMs: 1_000,
      authorization: () => Promise.resolve(undefined),
      fetchImpl: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(null, { headers: { "x-csrf-token": "shared" } });
      },
    });
    const tokens = await Promise.all([manager.get(), manager.get(), manager.get()]);
    expect(tokens.map((t) => t.token)).toEqual(["shared", "shared", "shared"]);
    expect(calls).toBe(1);
  });

  it("falls back to GET with a fresh deadline when HEAD times out, and cancels the probe body", async () => {
    const calls: FakeCall[] = [];
    const cancelled = { count: 0 };
    const manager = new CsrfManager({
      url: "https://sap.example.test/",
      timeoutMs: 150,
      authorization: () => Promise.resolve(undefined),
      fetchImpl: (url, init) => {
        calls.push({ method: String(init.method), url });
        if (init.method === "HEAD") return abortable(init.signal ?? undefined, 1_000, () => new Response(null));
        return abortable(init.signal ?? undefined, 50, () =>
          trackedResponse(200, { "x-csrf-token": "via-get" }, cancelled),
        );
      },
    });
    const state = await manager.get();
    expect(state.token).toBe("via-get");
    expect(calls.map((c) => c.method)).toEqual(["HEAD", "GET"]);
    expect(cancelled.count).toBe(1);
  });

  it("consumes the body of a 403 before retrying with a fresh token", async () => {
    const seen: FakeCall[] = [];
    let handshakes = 0;
    let forbidden: Response | undefined;
    const client = createApiClient({
      baseUrl: "https://sap.example.test",
      csrfEnabled: true,
      fetch: (url, init) => {
        const headers = init.headers as Record<string, string>;
        if (headers["X-CSRF-Token"] === "Fetch") {
          handshakes++;
          return Promise.resolve(new Response(null, { headers: { "x-csrf-token": `t${handshakes}` } }));
        }
        seen.push({ method: String(init.method), url, csrf: headers["X-CSRF-Token"] });
        if (headers["X-CSRF-Token"] === "t1") {
          forbidden = new Response("CSRF token validation failed", { status: 403, statusText: "Forbidden" });
          return Promise.resolve(forbidden);
        }
        return Promise.resolve(Response.json({ d: { ok: true } }));
      },
    });
    await client.post("/api/v1/Deploy", { id: 1 });
    expect(seen.map((s) => s.csrf)).toEqual(["t1", "t2"]);
    expect(handshakes).toBe(2);
    // The discarded 403 body was consumed, so the connection can be reused.
    expect(forbidden?.bodyUsed).toBe(true);
  });
});
