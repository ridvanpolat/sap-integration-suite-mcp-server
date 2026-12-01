/**
 * tests/resilience/faults.test.ts
 *
 * Fault-injection suite (R1–R6) against the local stub SAP server on
 * 127.0.0.1: 5xx, 429 with Retry-After, stalled body, slow headers, malformed
 * JSON, oversized bodies, connection reset, token expiry (401), circuit
 * breaker, bulkhead and cancellation.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { createApiClient, SapApiError, type ApiClientOptions } from "../../src/core/apiClient.js";
import { startStubSap, type StubSap } from "../support/stub-sap.js";

let stub: StubSap;

beforeAll(async () => {
  stub = await startStubSap();
});
afterEach(() => stub.reset());
afterAll(async () => {
  await stub.close();
});

const PATH = "/api/v1/IntegrationPackages";

function client(overrides: Partial<ApiClientOptions> = {}) {
  return createApiClient({
    baseUrl: stub.url,
    csrfEnabled: false,
    timeoutMs: 1_000,
    retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 50, maxRetryAfterMs: 2_000 },
    ...overrides,
  });
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return "OK";
  } catch (err) {
    return err instanceof SapApiError ? err.code : (err as Error).name;
  }
}

const apiRequests = (path = PATH) => stub.requests.filter((r) => r.path.startsWith(path));

describe("transient failures", () => {
  it("retries GET on 503 and succeeds", async () => {
    stub.route("GET", PATH, { kind: "text", status: 503 }, { kind: "json", body: { d: { results: [{ Id: "P1" }] } } });
    const res = await client().get(PATH);
    expect(res.data).toEqual([{ Id: "P1" }]);
    expect(apiRequests()).toHaveLength(2);
  });

  it("gives up after maxAttempts with UPSTREAM_UNAVAILABLE", async () => {
    stub.route("GET", PATH, { kind: "text", status: 502 });
    expect(await codeOf(client().get(PATH))).toBe("UPSTREAM_UNAVAILABLE");
    expect(apiRequests()).toHaveLength(3);
  });

  it("never retries mutations", async () => {
    stub.route("POST", PATH, { kind: "text", status: 503 });
    expect(await codeOf(client().post(PATH, { Id: "P1" }))).toBe("UPSTREAM_UNAVAILABLE");
    expect(apiRequests()).toHaveLength(1);
  });

  it("honours Retry-After on 429", async () => {
    stub.route(
      "GET",
      PATH,
      { kind: "retryAfter", status: 429, seconds: 1 },
      { kind: "json", body: { d: { results: [] } } },
    );
    const started = Date.now();
    await client().get(PATH);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(apiRequests()).toHaveLength(2);
  });

  it("does not wait for a Retry-After above the cap", async () => {
    stub.route("GET", PATH, { kind: "retryAfter", status: 429, seconds: 120 });
    const started = Date.now();
    expect(await codeOf(client().get(PATH))).toBe("UPSTREAM_RATE_LIMITED");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(apiRequests()).toHaveLength(1);
  });

  it("retries a reset connection for GET", async () => {
    stub.route("GET", PATH, { kind: "reset" }, { kind: "json", body: { d: { results: [] } } });
    await client().get(PATH);
    expect(apiRequests()).toHaveLength(2);
  });

  it("reports a reset connection for POST as UPSTREAM_NETWORK_ERROR without retry", async () => {
    stub.route("POST", PATH, { kind: "reset" });
    expect(await codeOf(client().post(PATH, {}))).toBe("UPSTREAM_NETWORK_ERROR");
    expect(apiRequests()).toHaveLength(1);
  });
});

describe("deadlines and limits", () => {
  it("times out slow headers within the deadline", async () => {
    stub.route("GET", PATH, { kind: "slowHeaders", delayMs: 3_000 });
    const started = Date.now();
    expect(await codeOf(client({ timeoutMs: 300 }).get(PATH))).toBe("UPSTREAM_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("times out a body that stalls after the headers", async () => {
    stub.route("GET", PATH, { kind: "stallBody" });
    const started = Date.now();
    expect(await codeOf(client({ timeoutMs: 300 }).get(PATH))).toBe("UPSTREAM_TIMEOUT");
    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("fails loudly on malformed JSON", async () => {
    stub.route("GET", PATH, { kind: "malformedJson" });
    expect(await codeOf(client().get(PATH))).toBe("UPSTREAM_INVALID_RESPONSE");
  });

  it("rejects an oversized body announced by Content-Length", async () => {
    stub.route("GET", PATH, { kind: "oversized", bytes: 200_000 });
    expect(await codeOf(client({ maxResponseBytes: 50_000 }).get(PATH))).toBe("PAYLOAD_TOO_LARGE");
  });

  it("aborts an oversized chunked body while streaming", async () => {
    stub.route("GET", PATH, { kind: "oversized", bytes: 200_000, contentLength: false });
    expect(await codeOf(client({ maxResponseBytes: 50_000 }).get(PATH))).toBe("PAYLOAD_TOO_LARGE");
  });

  it("applies a per-request limit below the client limit (JSON export)", async () => {
    stub.route("GET", PATH, { kind: "oversized", bytes: 20_000 });
    expect(
      await codeOf(client().request({ method: "GET", path: PATH, skipUnwrap: true, maxResponseBytes: 5_000 })),
    ).toBe("PAYLOAD_TOO_LARGE");
  });
});

describe("authentication state", () => {
  const oauth = () =>
    client({ auth: { type: "oauth2", tokenUrl: `${stub.url}/oauth/token`, clientId: "c", clientSecret: "s" } });

  it("refreshes the token once on 401 and succeeds", async () => {
    stub.route("GET", PATH, { kind: "text", status: 401 }, { kind: "json", body: { d: { results: [] } } });
    await oauth().get(PATH);
    expect(stub.tokenRequests()).toBe(2);
    expect(apiRequests()).toHaveLength(2);
    expect(apiRequests()[1]?.headers.authorization).toBe("Bearer stub-token-2");
  });

  it("reports UPSTREAM_UNAUTHORIZED when the refreshed token is also rejected", async () => {
    stub.route("GET", PATH, { kind: "text", status: 401 });
    expect(await codeOf(oauth().get(PATH))).toBe("UPSTREAM_UNAUTHORIZED");
    expect(stub.tokenRequests()).toBe(2);
    expect(apiRequests()).toHaveLength(2);
  });

  it("does not cache a failed token request", async () => {
    stub.tokenBehavior(
      { kind: "text", status: 401 },
      { kind: "json", body: { access_token: "after-failure", expires_in: 3600 } },
    );
    const c = oauth();
    expect(await codeOf(c.get(PATH))).toBe("UPSTREAM_UNAUTHORIZED");
    await c.get(PATH);
    expect(apiRequests().at(-1)?.headers.authorization).toBe("Bearer after-failure");
  });

  it("retries the token call on 503", async () => {
    stub.tokenBehavior(
      { kind: "text", status: 503 },
      { kind: "json", body: { access_token: "second-try", expires_in: 3600 } },
    );
    await oauth().get(PATH);
    expect(apiRequests()[0]?.headers.authorization).toBe("Bearer second-try");
  });
});

describe("circuit breaker and bulkhead", () => {
  it("opens after consecutive failures, fails fast, then recovers through a half-open trial", async () => {
    stub.route("GET", PATH, { kind: "text", status: 500 });
    const c = client({ retry: { maxAttempts: 1 }, circuitBreaker: { failureThreshold: 3, resetMs: 300 } });
    for (let i = 0; i < 3; i++) expect(await codeOf(c.get(PATH))).toBe("UPSTREAM_ERROR");
    expect(c.circuitState).toBe("open");
    const before = apiRequests().length;
    expect(await codeOf(c.get(PATH))).toBe("UPSTREAM_UNAVAILABLE");
    expect(apiRequests().length).toBe(before);

    await new Promise((r) => setTimeout(r, 350));
    stub.route("GET", PATH, { kind: "json", body: { d: { results: [] } } });
    expect(c.circuitState).toBe("half_open");
    expect(await codeOf(c.get(PATH))).toBe("OK");
    expect(c.circuitState).toBe("closed");
  });

  it("does not count client errors as failures", async () => {
    stub.route("GET", PATH, { kind: "text", status: 404 });
    const c = client({ circuitBreaker: { failureThreshold: 2, resetMs: 10_000 } });
    for (let i = 0; i < 4; i++) expect(await codeOf(c.get(PATH))).toBe("UPSTREAM_NOT_FOUND");
    expect(c.circuitState).toBe("closed");
  });

  it("rejects requests beyond the bulkhead queue", async () => {
    stub.route("GET", PATH, { kind: "slowHeaders", delayMs: 300 });
    const c = client({ bulkhead: { maxConcurrent: 1, maxQueue: 0 } });
    const first = c.get(PATH);
    expect(await codeOf(c.get(PATH))).toBe("CONCURRENCY_LIMIT");
    await first;
  });
});

describe("cancellation", () => {
  it("aborts an in-flight request when the caller's signal aborts", async () => {
    stub.route("GET", PATH, { kind: "stallBody" });
    const controller = new AbortController();
    const scoped = client({ timeoutMs: 10_000 }).withContext({ signal: controller.signal });
    const pending = codeOf(scoped.get(PATH));
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    expect(await pending).toBe("AbortError");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("cancels a pending retry back-off", async () => {
    stub.route("GET", PATH, { kind: "retryAfter", status: 503, seconds: 2 });
    const controller = new AbortController();
    const scoped = client().withContext({ signal: controller.signal });
    const pending = codeOf(scoped.get(PATH));
    setTimeout(() => controller.abort(), 150);
    const started = Date.now();
    expect(await pending).toBe("AbortError");
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
