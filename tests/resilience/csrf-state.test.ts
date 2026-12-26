/**
 * tests/resilience/csrf-state.test.ts
 *
 * R6: CSRF invalidation is scoped to the failing token, failed
 * handshakes are never cached, and bodies that are not needed are cancelled.
 * ADR 0015: the token is fetched with GET at the root of the service a write
 * goes to, and only on demand where SAP's definition doesn't mention one.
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
      fetchImpl: () => Promise.resolve(new Response(null, { headers: { "x-csrf-token": `token-${++n}` } })),
    });
    const first = await manager.get(undefined);
    expect(first.token).toBe("token-1");
    manager.invalidate("some-older-token");
    expect((await manager.get(undefined)).token).toBe("token-1");
    manager.invalidate("token-1");
    expect((await manager.get(undefined)).token).toBe("token-2");
  });

  it("never caches a failed handshake", async () => {
    let n = 0;
    const manager = new CsrfManager({
      url: "https://sap.example.test/",
      timeoutMs: 1_000,
      fetchImpl: () =>
        Promise.resolve(
          ++n === 1 ? new Response(null, { status: 200 }) : new Response(null, { headers: { "x-csrf-token": "ok" } }),
        ),
    });
    await expect(manager.get(undefined)).rejects.toThrow(/did not return an X-CSRF-Token/);
    expect((await manager.get(undefined)).token).toBe("ok");
  });

  it("shares one in-flight handshake between concurrent callers", async () => {
    let calls = 0;
    const manager = new CsrfManager({
      url: "https://sap.example.test/",
      timeoutMs: 1_000,
      fetchImpl: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(null, { headers: { "x-csrf-token": "shared" } });
      },
    });
    const tokens = await Promise.all([manager.get(undefined), manager.get(undefined), manager.get(undefined)]);
    expect(tokens.map((t) => t.token)).toEqual(["shared", "shared", "shared"]);
    expect(calls).toBe(1);
  });

  it("asks with GET, as SAP documents, and cancels the body it does not need", async () => {
    const calls: FakeCall[] = [];
    const cancelled = { count: 0 };
    const manager = new CsrfManager({
      url: "https://sap.example.test/api/v1/",
      timeoutMs: 1_000,
      fetchImpl: (url, init) => {
        calls.push({
          method: String(init.method),
          url,
          csrf: (init.headers as Record<string, string>)["X-CSRF-Token"],
        });
        return Promise.resolve(trackedResponse(200, { "x-csrf-token": "via-get" }, cancelled));
      },
    });
    expect((await manager.get(undefined)).token).toBe("via-get");
    expect(calls).toEqual([{ method: "GET", url: "https://sap.example.test/api/v1/", csrf: "Fetch" }]);
    expect(cancelled.count).toBe(1);
  });

  it("reports a handshake that exceeds its deadline as a timeout and tries again on the next write", async () => {
    let n = 0;
    const manager = new CsrfManager({
      url: "https://sap.example.test/",
      timeoutMs: 50,
      fetchImpl: (_url, init) =>
        abortable(
          init.signal ?? undefined,
          ++n === 1 ? 1_000 : 0,
          () => new Response(null, { headers: { "x-csrf-token": "later" } }),
        ),
    });
    await expect(manager.get(undefined)).rejects.toMatchObject({ code: "UPSTREAM_TIMEOUT", method: "GET" });
    expect((await manager.get(undefined)).token).toBe("later");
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

describe("a CSRF handshake that SAP refuses with 401", () => {
  /** SAP that takes no access token before the `valid`th. Its log has the requests with the number of their token. */
  function sap(valid: number, auth: "oauth2" | "bearer" = "oauth2") {
    const log: string[] = [];
    let issued = 0;
    const client = createApiClient({
      baseUrl: "https://sap.example.test",
      csrfEnabled: true,
      auth:
        auth === "bearer"
          ? { type: "bearer", token: "1" }
          : { type: "oauth2", tokenUrl: "https://sap.example.test/oauth/token", clientId: "c", clientSecret: "s" },
      fetch: async (url, init) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (url.endsWith("/oauth/token")) return Response.json({ access_token: String(++issued) });
        const { Authorization: authorization = "", "X-CSRF-Token": csrf } = init.headers as Record<string, string>;
        const token = Number(authorization.replace("Bearer ", ""));
        log.push(`${csrf === "Fetch" ? "handshake" : String(init.method)} ${token}`);
        if (token < valid) return new Response(null, { status: 401 });
        return csrf === "Fetch" ? new Response(null, { headers: { "x-csrf-token": "t" } }) : Response.json({ d: {} });
      },
    });
    return { client, log };
  }

  it("gets another access token, like a request that SAP refuses", async () => {
    const { client, log } = sap(2);
    await client.post("/api/v1/Deploy", { id: 1 });
    expect(log).toEqual(["handshake 1", "handshake 2", "POST 2"]);
    await client.post("/api/v1/Deploy", { id: 2 });
    expect(log.slice(3)).toEqual(["POST 2"]);
  });

  it("gets one for all writes that wait for it", async () => {
    const { client, log } = sap(2);
    await Promise.all([1, 2, 3].map((id) => client.post("/api/v1/Deploy", { id })));
    expect(log).toEqual(["handshake 1", "handshake 2", "POST 2", "POST 2", "POST 2"]);
  });

  it("fails after one repetition, and the write isn't sent", async () => {
    const { client, log } = sap(9);
    await expect(client.post("/api/v1/Deploy", {})).rejects.toMatchObject({ code: "UPSTREAM_UNAUTHORIZED" });
    expect(log).toEqual(["handshake 1", "handshake 2"]);
    const fixed = sap(9, "bearer");
    await expect(fixed.client.post("/api/v1/Deploy", {})).rejects.toMatchObject({ code: "UPSTREAM_UNAUTHORIZED" });
    expect(fixed.log).toEqual(["handshake 1"]);
  });
});

describe("ADR 0015: one CSRF token per published service", () => {
  /** SAP stub: hands out one token per service root and refuses writes without it, as the service demands. */
  function service(answer: (call: FakeCall) => Response | undefined) {
    const calls: FakeCall[] = [];
    const fetch = (url: string, init: RequestInit): Promise<Response> => {
      const headers = init.headers as Record<string, string>;
      const call = { method: String(init.method), url, csrf: headers["X-CSRF-Token"] };
      calls.push(call);
      if (call.csrf === "Fetch") {
        return Promise.resolve(new Response(null, { headers: { "x-csrf-token": `token of ${url}` } }));
      }
      return Promise.resolve(answer(call) ?? Response.json({ d: { ok: true } }));
    };
    return { calls, fetch };
  }

  it("fetches the token at the root of the service a write goes to", async () => {
    const sap = service(() => undefined);
    const client = createApiClient({
      baseUrl: "https://edge.example.test",
      services: [
        { root: "/local/api/v1", csrf: "fetch" },
        { root: "/local/api/eic/v1", csrf: "fetch" },
      ],
      fetch: sap.fetch,
    });
    await client.post("/local/api/eic/v1/Jobs", {});
    await client.delete("/local/api/v1/MessagingQueues('Q1')");
    await client.post("/local/api/eic/v1/Jobs", {});
    expect(sap.calls).toEqual([
      { method: "GET", url: "https://edge.example.test/local/api/eic/v1/", csrf: "Fetch" },
      {
        method: "POST",
        url: "https://edge.example.test/local/api/eic/v1/Jobs",
        csrf: "token of https://edge.example.test/local/api/eic/v1/",
      },
      { method: "GET", url: "https://edge.example.test/local/api/v1/", csrf: "Fetch" },
      {
        method: "DELETE",
        url: "https://edge.example.test/local/api/v1/MessagingQueues('Q1')",
        csrf: "token of https://edge.example.test/local/api/v1/",
      },
      {
        method: "POST",
        url: "https://edge.example.test/local/api/eic/v1/Jobs",
        csrf: "token of https://edge.example.test/local/api/eic/v1/",
      },
    ]);
  });

  const onDemand = [{ root: "/intas/entities/v1", csrf: "on-demand" }] as const;

  it("sends an on-demand service no handshake while SAP accepts writes without a token", async () => {
    const sap = service(() => undefined);
    const client = createApiClient({ baseUrl: "https://ia.example.test", services: onDemand, fetch: sap.fetch });
    await client.post("/intas/entities/v1/Vendor", {});
    expect(sap.calls.map((c) => [c.method, c.csrf])).toEqual([["POST", undefined]]);
  });

  it("fetches a token once SAP asks for one, and sends it from then on", async () => {
    const required = { status: 403, headers: { "x-csrf-token": "Required" } };
    const sap = service((call) => (call.csrf ? undefined : new Response("CSRF token required", required)));
    const client = createApiClient({ baseUrl: "https://ia.example.test", services: onDemand, fetch: sap.fetch });
    await client.post("/intas/entities/v1/Vendor", {});
    await client.post("/intas/entities/v1/Vendor", {});
    const token = "token of https://ia.example.test/intas/entities/v1/";
    expect(sap.calls.map((c) => [c.method, c.csrf])).toEqual([
      ["POST", undefined],
      ["GET", "Fetch"],
      ["POST", token],
      ["POST", token],
    ]);
  });

  it("reports a 403 that does not ask for a token without sending the write again", async () => {
    const sap = service(() => new Response("missing role", { status: 403 }));
    const client = createApiClient({ baseUrl: "https://ia.example.test", services: onDemand, fetch: sap.fetch });
    await expect(client.post("/intas/entities/v1/Vendor", {})).rejects.toMatchObject({ code: "UPSTREAM_FORBIDDEN" });
    expect(sap.calls).toHaveLength(1);
  });
});
