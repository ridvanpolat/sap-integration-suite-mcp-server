/**
 * tests/resilience/rate-limit.test.ts
 *
 * The request rate limit towards each SAP service (SAP_RATE_LIMIT_PER_MINUTE, SAP_RATE_LIMIT_BURST)
 * and the pause after SAP answers 429: requests wait for their slot, a wait longer than the request
 * deadline is refused without calling SAP, and a throttled tenant is left alone until Retry-After.
 */

import { readFileSync } from "node:fs";
import { describe, it, expect, afterEach, vi } from "vitest";
import { createApiClient, SapApiError, type ApiClientOptions } from "../../src/core/apiClient.js";
import {
  MAX_RATE_LIMIT_PAUSE_MS,
  RateLimitExceededError,
  RateLimiter,
  type RateLimiterOptions,
} from "../../src/core/http/resilience.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { createRuntime } from "../../src/runtime.js";
import { connectHarness, textOf, CHARACTERIZATION_ENV, type ConnectedHarness } from "../characterization/harness.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await h?.close();
  h = undefined;
});

describe("RateLimiter", () => {
  function limiter(options: Partial<RateLimiterOptions> = {}) {
    vi.useFakeTimers({ now: 1_000_000 });
    const events: string[] = [];
    const instance = new RateLimiter({
      perMinute: 60, // one request per second
      burst: 3,
      maxWaitMs: 10_000,
      onEvent: (event) => events.push(event),
      ...options,
    });
    const done: number[] = [];
    const acquire = (signal?: AbortSignal) => instance.acquire(signal).then(() => done.push(Date.now() - 1_000_000));
    return { instance, events, done, acquire };
  }

  it("lets a burst through at once and then one request per interval", async () => {
    const { acquire, done, events } = limiter();
    const all = Promise.all([acquire(), acquire(), acquire(), acquire(), acquire()]);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toEqual([0, 0, 0]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toEqual([0, 0, 0, 1_000]);
    await vi.advanceTimersByTimeAsync(1_000);
    await all;
    expect(done).toEqual([0, 0, 0, 1_000, 2_000]);
    expect(events).toEqual(["delayed", "delayed"]);
  });

  it("gives unused capacity back over time", async () => {
    const { acquire, done } = limiter();
    await Promise.all([acquire(), acquire(), acquire()]);
    await vi.advanceTimersByTimeAsync(3_000);
    await Promise.all([acquire(), acquire(), acquire()]);
    expect(done).toEqual([0, 0, 0, 3_000, 3_000, 3_000]);
  });

  const POLICY = readFileSync(new URL("../../docs/sap-api-policy.md", import.meta.url), "utf8");
  const ADVICE =
    /PER_MINUTE=(\d+)\nSAP_RATE_LIMIT_BURST=(\d+)\n```\n\nThis sends at most (\d+) requests in any second/g;
  const advised = [...POLICY.matchAll(ADVICE)].map(([, ...numbers]) => numbers.map(Number) as [number, number, number]);

  it("docs/sap-api-policy.md has advice for two deployments", () => expect(advised).toHaveLength(2));

  it.each(advised)("%i a minute after a burst of %i are at most %i in any second", async (perMinute, burst, most) => {
    const { acquire, done } = limiter({ perMinute, burst, maxWaitMs: 60_000 });
    const all = Promise.all(Array.from({ length: 200 }, () => acquire()));
    await vi.advanceTimersByTimeAsync(60_000);
    await all;
    const inSecond = done.map((start) => done.filter((at) => at >= start && at <= start + 1_000).length);
    expect(Math.max(...inSecond)).toBe(most);
  });

  it("refuses a wait longer than the limit without taking a slot", async () => {
    const { instance, acquire, events } = limiter({ burst: 1, maxWaitMs: 1_500 });
    await acquire();
    const second = acquire(); // waits 1 s
    const refused = await instance.acquire().catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(RateLimitExceededError);
    expect(refused).toMatchObject({ upstream: false, retryInMs: 2_000 });
    expect((refused as Error).message).toContain("SAP_RATE_LIMIT_PER_MINUTE");
    await vi.advanceTimersByTimeAsync(1_000);
    await second;
    // The refused request took no slot: the next one is due one interval after the second.
    const third = acquire();
    await vi.advanceTimersByTimeAsync(1_000);
    await third;
    expect(events).toEqual(["delayed", "rejected", "delayed"]);
  });

  it("does not limit with perMinute 0", async () => {
    const { acquire, done, events } = limiter({ perMinute: 0, burst: 1 });
    await Promise.all(Array.from({ length: 200 }, () => acquire()));
    expect(done.every((t) => t === 0)).toBe(true);
    expect(events).toEqual([]);
  });

  it("holds every request back during a pause, also with the rate limit off", async () => {
    const { instance, acquire, done, events } = limiter({ perMinute: 0 });
    instance.pause(2_000);
    instance.pause(500); // a shorter pause never shortens a running one
    const waiting = Promise.all([acquire(), acquire()]);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(done).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(done).toEqual([2_000, 2_000]);
    expect(events).toEqual(["paused", "delayed", "delayed"]);
  });

  it("refuses requests during a pause longer than the limit and bounds the pause", async () => {
    const { instance } = limiter({ maxWaitMs: 1_000 });
    instance.pause(24 * 3_600_000);
    const refused = await instance.acquire().catch((err: unknown) => err);
    expect(refused).toMatchObject({ upstream: true, retryInMs: MAX_RATE_LIMIT_PAUSE_MS });
    expect((refused as Error).message).toContain("Retry-After");
    await vi.advanceTimersByTimeAsync(MAX_RATE_LIMIT_PAUSE_MS);
    await expect(instance.acquire()).resolves.toBeUndefined();
  });

  it("stops waiting when the request is cancelled", async () => {
    const { instance, acquire } = limiter({ burst: 1 });
    await acquire();
    const controller = new AbortController();
    const waiting = instance.acquire(controller.signal).catch((err: unknown) => (err as Error).name);
    controller.abort();
    await expect(waiting).resolves.toBe("AbortError");
  });
});

describe("API client", () => {
  function clientWith(responses: Array<() => Response>, overrides: Partial<ApiClientOptions> = {}) {
    const calls: Array<{ at: number; method: string; path: string }> = [];
    const started = performance.now();
    const events: string[] = [];
    const client = createApiClient({
      baseUrl: "https://cpi.example.test",
      csrfEnabled: false,
      timeoutMs: 400,
      retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 2, maxRetryAfterMs: 2_000 },
      fetch: (input, init) => {
        calls.push({
          at: performance.now() - started,
          method: init?.method ?? "GET",
          path: new URL(String(input)).pathname,
        });
        const next = responses.length > 1 ? responses.shift() : responses[0];
        return Promise.resolve(next ? next() : Response.json({ d: { results: [] } }));
      },
      telemetry: { onRateLimit: (event) => events.push(event) },
      ...overrides,
    });
    return { client, calls, events };
  }
  const ok = () => Response.json({ d: { results: [] } });
  const throttled = (retryAfter?: string) => () =>
    new Response("Too Many Requests", { status: 429, headers: retryAfter ? { "retry-after": retryAfter } : {} });

  async function failure(promise: Promise<unknown>): Promise<SapApiError> {
    const err = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(SapApiError);
    return err as SapApiError;
  }

  it("spaces requests beyond the burst", async () => {
    // 50 ms per request after a burst of two.
    const { client, calls, events } = clientWith([ok], { rateLimit: { perMinute: 1200, burst: 2 } });
    await Promise.all([client.get("/a"), client.get("/b"), client.get("/c"), client.get("/d")]);
    expect(calls).toHaveLength(4);
    // Lower bounds only: the third and fourth request wait one and two intervals after the burst. `at`
    // counts from before the first request got its slot; its fetch can come milliseconds after that.
    expect(calls[2]!.at).toBeGreaterThanOrEqual(45);
    expect(calls[3]!.at).toBeGreaterThanOrEqual(95);
    expect(events).toEqual(["delayed", "delayed"]);
  });

  it("refuses a request whose slot is beyond its deadline, without calling SAP", async () => {
    const { client, calls, events } = clientWith([ok], { rateLimit: { perMinute: 1, burst: 1 } });
    await client.get("/a");
    const err = await failure(client.get("/b"));
    expect(err).toMatchObject({ code: "RATE_LIMITED", status: 429 });
    expect(err.message).toContain("SAP_RATE_LIMIT_PER_MINUTE");
    expect(err.retryAfterMs).toBeGreaterThan(50_000);
    expect(calls).toHaveLength(1);
    expect(events).toEqual(["rejected"]);
  });

  it("does not limit without a configured rate", async () => {
    const { client, calls, events } = clientWith([ok]);
    await Promise.all(Array.from({ length: 30 }, (_, i) => client.get(`/p${i}`)));
    expect(calls).toHaveLength(30);
    expect(events).toEqual([]);
  });

  it("after a 429 holds other requests to the service back until Retry-After has passed", async () => {
    // A POST is not retried (ADR 0005), so the only later request is the GET below.
    const { client, calls, events } = clientWith([throttled("1"), ok], { timeoutMs: 3_000 });
    const err = await failure(client.post("/orders", { a: 1 }));
    expect(err).toMatchObject({ code: "UPSTREAM_RATE_LIMITED", status: 429 });
    const throttledAt = calls[0]!.at;
    await client.get("/b");
    expect(calls.map((c) => c.method)).toEqual(["POST", "GET"]);
    expect(calls[1]!.at - throttledAt).toBeGreaterThanOrEqual(950);
    expect(events).toEqual(["paused", "delayed"]);
  });

  it("pauses for one second when the 429 names no Retry-After", async () => {
    const { client, calls } = clientWith([throttled(), ok], { timeoutMs: 3_000 });
    await failure(client.post("/orders", { a: 1 }));
    await client.get("/b");
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(950);
  });

  it("refuses requests while SAP asks for a pause longer than the deadline", async () => {
    const { client, calls, events } = clientWith([throttled("120"), ok]);
    await failure(client.get("/a")); // Retry-After above SAP_RETRY_MAX_RETRY_AFTER_MS: not retried
    const err = await failure(client.get("/b"));
    expect(err).toMatchObject({ code: "UPSTREAM_RATE_LIMITED", status: 429 });
    expect(err.message).toContain("SAP is throttling this service");
    expect(err.retryAfterMs).toBeGreaterThan(100_000);
    expect(calls).toHaveLength(1);
    expect(events).toEqual(["paused", "rejected"]);
  });
});

describe("configuration and telemetry", () => {
  it("defaults to 600 requests a minute with a burst of 50", () => {
    expect(parseEnvConfig({}).resilience).toMatchObject({ rateLimitPerMinute: 600, rateLimitBurst: 50 });
    expect(parseEnvConfig({ SAP_RATE_LIMIT_PER_MINUTE: "0", SAP_RATE_LIMIT_BURST: "5" }).resilience).toMatchObject({
      rateLimitPerMinute: 0,
      rateLimitBurst: 5,
    });
    expect(() => parseEnvConfig({ SAP_RATE_LIMIT_PER_MINUTE: "-1" })).toThrow();
    expect(() => parseEnvConfig({ SAP_RATE_LIMIT_BURST: "0" })).toThrow();
  });

  it("applies the configured limit per SAP service and reports the refusal as RATE_LIMITED", async () => {
    h = await connectHarness({
      ...CHARACTERIZATION_ENV,
      SAP_RATE_LIMIT_PER_MINUTE: "1",
      SAP_RATE_LIMIT_BURST: "1",
      SAP_TIMEOUT_MS: "1000",
    });
    const call = () =>
      h!.client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "P1" } });
    // The limit counts requests to the service's API (not the token request); the next slot is a minute away.
    expect((await call()).isError).toBe(false);
    const refused = await call();
    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toMatch(/^\[RATE_LIMITED\] /);
    // Another service has its own limit.
    const other = await h.client.callTool({ name: "sap_apim_query_entities", arguments: { entity: "APIProxies" } });
    expect(textOf(other)).not.toContain("RATE_LIMITED");
  });

  it("counts rate limit events per service and logs a pause", async () => {
    const records: Array<Record<string, unknown>> = [];
    // Retry-After above SAP_RETRY_MAX_RETRY_AFTER_MS: the request is not retried, the service is paused.
    const responses = [new Response("", { status: 429, headers: { "retry-after": "120" } })];
    const runtime = createRuntime(
      parseEnvConfig({ SAP_CPI_URL: "https://cpi.example.test", SAP_TIMEOUT_MS: "500", LOG_LEVEL: "info" }),
      {
        metrics: true,
        fetch: () => Promise.resolve(responses.shift() ?? Response.json({ d: {} })),
        logger: {
          child: function () {
            return this;
          },
          debug: () => undefined,
          info: (event: string, fields?: Record<string, unknown>) =>
            void records.push({ event, level: "info", ...fields }),
          warn: (event: string, fields?: Record<string, unknown>) =>
            void records.push({ event, level: "warn", ...fields }),
          error: () => undefined,
        } as never,
      },
    );
    const client = runtime.domain("cloud-integration")!.client;
    await client.get("/api/v1/x").catch(() => undefined);
    await client.get("/api/v1/y").catch(() => undefined);
    const metrics = runtime.metrics.render();
    expect(metrics).toContain('sap_rate_limit_events_total{domain="cloud-integration",event="paused"} 1');
    expect(metrics).toContain('sap_rate_limit_events_total{domain="cloud-integration",event="rejected"} 1');
    expect(records.filter((r) => r["event"] === "sap.rate_limit")).toEqual([
      expect.objectContaining({ level: "warn", state: "paused" }),
    ]);
  });
});
