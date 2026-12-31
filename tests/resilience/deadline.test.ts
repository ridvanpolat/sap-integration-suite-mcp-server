/**
 * tests/resilience/deadline.test.ts
 *
 * Regression tests for finding R1: the request timeout must cover the
 * response body, not only the headers — for API calls and for the OAuth2
 * token call. Runs against the local stub SAP server on 127.0.0.1.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { createApiClient } from "../../src/core/apiClient.js";
import { fetchAttempt } from "../../src/core/http/transport.js";
import { startStubSap, type StubSap } from "../support/stub-sap.js";

let stub: StubSap;

beforeAll(async () => {
  stub = await startStubSap();
});
afterEach(() => stub.reset());
afterAll(async () => {
  await stub.close();
});

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<{ settled: boolean; error?: unknown }> {
  return Promise.race([
    promise.then(
      () => ({ settled: true }),
      (error: unknown) => ({ settled: true, error }),
    ),
    new Promise<{ settled: boolean }>((resolve) => setTimeout(() => resolve({ settled: false }), ms)),
  ]);
}

describe("R1: deadlines cover headers and body", () => {
  it("fails an API call whose body stalls after the headers within the configured deadline", async () => {
    stub.route("GET", "/api/v1/IntegrationPackages", { kind: "stallBody" });
    const client = createApiClient({ baseUrl: stub.url, timeoutMs: 500, csrfEnabled: false });
    const started = Date.now();
    const outcome = await settleWithin(client.get("/api/v1/IntegrationPackages"), 3_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("fails an OAuth2 token call whose body stalls within the configured deadline", async () => {
    stub.tokenBehavior({ kind: "stallBody" });
    const client = createApiClient({
      baseUrl: stub.url,
      timeoutMs: 500,
      csrfEnabled: false,
      auth: { type: "oauth2", tokenUrl: `${stub.url}/oauth/token`, clientId: "c", clientSecret: "s" },
    });
    const started = Date.now();
    const outcome = await settleWithin(client.get("/api/v1/IntegrationPackages"), 3_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.error).toBeInstanceOf(Error);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("fails a call whose connection ignores the end of the deadline or the caller's cancellation", async () => {
    const deaf = createApiClient({
      baseUrl: "https://acme.example.test",
      timeoutMs: 100,
      csrfEnabled: false,
      fetch: () => new Promise(() => undefined),
    });
    const late = await settleWithin(deaf.get("/api/v1/IntegrationPackages"), 1_000);
    expect(late).toMatchObject({ settled: true, error: { code: "UPSTREAM_TIMEOUT" } });
    const controller = new AbortController();
    const patient = createApiClient({
      baseUrl: "https://acme.example.test",
      csrfEnabled: false,
      fetch: () => new Promise(() => undefined),
    }).withContext({ signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const cancelled = await settleWithin(patient.get("/api/v1/IntegrationPackages"), 1_000);
    expect(cancelled.settled).toBe(true);
  });

  it("fails a call whose body takes no notice of the deadline, and throws away what comes later", async () => {
    const attempt = (fetchImpl: () => Promise<Response>) => {
      const options = { url: "https://acme.example.test", init: {}, timeoutMs: 50, maxBytes: 1024, fetchImpl } as const;
      return settleWithin(fetchAttempt({ ...options, read: "body" }), 1_000);
    };
    const endless = () => new Response(new ReadableStream({ pull: () => new Promise(() => undefined) }));
    const late = { settled: true, error: { name: "DeadlineExceededError" } };
    expect(await attempt(() => Promise.resolve(endless()))).toMatchObject(late);
    // A body that nobody reads would keep its connection.
    const cancel = vi.fn();
    const answer = new Response(new ReadableStream({ cancel }));
    expect(await attempt(() => new Promise((resolve) => setTimeout(() => resolve(answer), 100)))).toMatchObject(late);
    expect(cancel).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });
});
