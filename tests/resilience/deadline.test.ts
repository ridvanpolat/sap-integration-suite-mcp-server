/**
 * tests/resilience/deadline.test.ts
 *
 * Regression tests for finding R1: the request timeout must cover the
 * response body, not only the headers — for API calls and for the OAuth2
 * token call. Runs against the local stub SAP server on 127.0.0.1.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { createApiClient } from "../../src/core/apiClient.js";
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
});
