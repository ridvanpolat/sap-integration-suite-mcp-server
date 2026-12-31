/**
 * tests/resilience/optional-reads.test.ts
 *
 * Reads that a call can do without (docs/adr/0005). When they fail, they must neither hold up nor stop the request that
 * matters.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient, OptionalReads, SapApiError, type ApiClientOptions } from "../../src/core/apiClient.js";
import { RequestCancelledError } from "../../src/core/http/transport.js";

const PATH = "/api/v1/IntegrationPackages";
const LIMIT = 10_000;

/** SAP that answers with one status after the other, and with the last one from then on. */
function sapWith(statuses: readonly number[], options: Partial<ApiClientOptions> = {}) {
  const left = [...statuses];
  const fetch = vi.fn((_url: string, _init: RequestInit) => {
    const status = (left.length > 1 ? left.shift() : left[0]) ?? 200;
    return Promise.resolve(Response.json({ d: { results: [] } }, { status }));
  });
  const client = createApiClient({
    baseUrl: "https://acme.example.test",
    csrfEnabled: false,
    retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1, maxRetryAfterMs: 1_000 },
    circuitBreaker: { failureThreshold: 2, resetMs: 60_000 },
    fetch,
    ...options,
  });
  return { client, extras: new OptionalReads(client), fetch };
}

/** SAP that answers when it is told to. */
function slowSap(options: Partial<ApiClientOptions> = {}) {
  const asked: Array<{ readonly path: string; readonly answer: () => void }> = [];
  const fetch = vi.fn(
    (url: string) =>
      new Promise<Response>((resolve) => {
        asked.push({ path: new URL(url).pathname, answer: () => resolve(Response.json({ d: { results: [] } })) });
      }),
  );
  return { ...sapWith([], { fetch, ...options }), fetch, asked };
}

const codeOf = (reading: Promise<unknown>) =>
  reading.then(
    () => "OK",
    (error: unknown) => (error instanceof SapApiError ? error.code : String(error)),
  );
/** Goes on until nothing happens any more without an answer of SAP. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

afterEach(() => vi.useRealTimers());

describe("a read that a call can do without", () => {
  it("is sent once, when any other one is sent three times", async () => {
    const { client, extras, fetch } = sapWith([503]);
    expect(await codeOf(extras.get(PATH))).toBe("UPSTREAM_UNAVAILABLE");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await codeOf(client.get(PATH))).toBe("UPSTREAM_UNAVAILABLE");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("gives up when the caller does, and says so", async () => {
    const { client } = slowSap();
    const caller = new AbortController();
    const reading = new OptionalReads(client).request({ path: PATH, signal: caller.signal });
    caller.abort(new Error("The session has ended"));
    await expect(reading).rejects.toBeInstanceOf(RequestCancelledError);
  });
});

describe("the circuit breaker", () => {
  it("doesn't open for them, however often they fail", async () => {
    const { client, extras } = sapWith([500, 500, 500, 500, 200]);
    for (const _ of [1, 2, 3, 4]) expect(await codeOf(extras.get(PATH))).toBe("UPSTREAM_ERROR");
    expect(client.circuitState).toBe("closed");
    expect(await codeOf(client.post(PATH, {}))).toBe("OK");
  });

  it("doesn't stay closed for them either when the requests that matter fail", async () => {
    const { client, extras } = sapWith([500, 200, 500]);
    expect(await codeOf(client.post(PATH, {}))).toBe("UPSTREAM_ERROR");
    expect(await codeOf(extras.get(PATH))).toBe("OK");
    expect(await codeOf(client.post(PATH, {}))).toBe("UPSTREAM_ERROR");
    expect(client.circuitState).toBe("open");
  });

  it("lets none of them through until the one trial after an outage has passed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const { client, fetch } = sapWith([500, 500, 200]);
    for (const _ of [1, 2]) await codeOf(client.post(PATH, {}));
    const optional = () => codeOf(new OptionalReads(client).get(PATH));
    expect([client.circuitState, await optional()]).toEqual(["open", "UPSTREAM_UNAVAILABLE"]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect([client.circuitState, await optional()]).toEqual(["half_open", "UPSTREAM_UNAVAILABLE"]);
    let answer: (response: Response) => void = () => undefined;
    fetch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const trial = codeOf(client.post(PATH, {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(await optional()).toBe("UPSTREAM_UNAVAILABLE");
    expect(fetch).toHaveBeenCalledTimes(3);

    answer(Response.json({ d: {} }));
    expect(await trial).toBe("OK");
    expect([client.circuitState, await optional()]).toEqual(["closed", "OK"]);
  });
});

describe("the time for them", () => {
  const clock = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const never = () => new Promise<Response>(() => undefined);

  /** The codes after so many milliseconds; undefined where there is no answer yet. */
  const codesOf = (...readings: ReadonlyArray<Promise<unknown>>) => {
    const codes: Array<string | undefined> = readings.map(() => undefined);
    readings.forEach((reading, index) => void codeOf(reading).then((code) => (codes[index] = code)));
    return async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      return [...codes];
    };
  };

  it.each([
    [30_000, LIMIT],
    [4_000, 4_000],
  ])("ends one after 10 seconds at most: with a limit of %i ms for any request, after %i", async (timeoutMs, end) => {
    clock();
    const outcomes: unknown[] = [];
    const telemetry = { onAttempt: ({ outcome }: { outcome: unknown }) => outcomes.push(outcome) };
    const { extras } = sapWith([], { timeoutMs, fetch: never, telemetry });
    const after = codesOf(extras.get(PATH));
    expect(await after(end - 1)).toEqual([undefined]);
    expect(await after(1)).toEqual(["UPSTREAM_TIMEOUT"]);
    // Nobody has cancelled anything.
    expect(outcomes).toEqual(["timeout"]);
  });

  it("is the same 10 seconds for all of them together, and nothing is sent after that", async () => {
    clock();
    const { extras, asked, fetch } = slowSap();
    const both = extras.get("/first").then(() => extras.get("/second"));
    const after = codesOf(both);
    await after(6_000);
    asked[0]?.answer();
    expect(await after(LIMIT - 6_001)).toEqual([undefined]);
    expect(asked.map(({ path }) => path)).toEqual(["/first", "/second"]);
    expect(await after(1)).toEqual(["UPSTREAM_TIMEOUT"]);
    expect(await codeOf(extras.get("/third"))).toBe("UPSTREAM_TIMEOUT");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("goes on while one waits for a place, for a sign-in or for the request rate", async () => {
    clock();
    const full = slowSap({ bulkhead: { maxConcurrent: 1, maxQueue: 5 } });
    void codeOf(full.client.get(PATH));
    const auth = {
      type: "oauth2",
      tokenUrl: "https://acme.example.test/token",
      clientId: "a",
      clientSecret: "b",
    } as const;
    const signingIn = sapWith([], { auth, fetch: never });
    // One request a minute: the second would have to wait for 60 seconds, which is known at once.
    const limited = sapWith([200], { rateLimit: { perMinute: 1, burst: 1 } });
    await limited.client.get(PATH);
    const after = codesOf(...[full, signingIn, limited].map(({ client }) => new OptionalReads(client).get(PATH)));
    expect(await after(LIMIT - 1)).toEqual([undefined, undefined, "RATE_LIMITED"]);
    expect(await after(1)).toEqual(["UPSTREAM_TIMEOUT", "UPSTREAM_TIMEOUT", "RATE_LIMITED"]);
    // Only the request that has the place is at SAP.
    expect(full.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("a place at SAP", () => {
  it("goes to every other request first", async () => {
    const { client, extras, asked } = slowSap({ bulkhead: { maxConcurrent: 1, maxQueue: 5 } });
    const all = [client.get("/now"), extras.get("/optional"), client.get("/later"), client.get("/last")].map(codeOf);
    for (const n of [0, 1, 2, 3]) {
      await settle();
      expect(asked).toHaveLength(n + 1);
      asked[n]?.answer();
    }
    expect(await Promise.all(all)).toEqual(["OK", "OK", "OK", "OK"]);
    expect(asked.map(({ path }) => path)).toEqual(["/now", "/later", "/last", "/optional"]);
  });

  it("goes to them only for half of what there is, so that some are left for any other request", async () => {
    const { client, extras, asked } = slowSap({ bulkhead: { maxConcurrent: 4, maxQueue: 9 } });
    const optional = [1, 2, 3, 4].map((n) => codeOf(extras.get(`/optional${n}`)));
    await settle();
    expect(asked.map(({ path }) => path)).toEqual(["/optional1", "/optional2"]);
    const others = [1, 2, 3].map((n) => codeOf(client.get(`/other${n}`)));
    await settle();
    expect(asked.slice(2).map(({ path }) => path)).toEqual(["/other1", "/other2"]);
    // A place of theirs becomes free: the other request that waits is first, and then it is their turn again.
    for (const n of [0, 1, 2, 3, 4, 5, 6]) {
      asked[n]?.answer();
      await settle();
    }
    expect(asked.slice(4).map(({ path }) => path)).toEqual(["/other3", "/optional3", "/optional4"]);
    expect(await Promise.all([...optional, ...others])).toEqual(Array(7).fill("OK"));
  });

  it.each([
    [1, 1],
    [2, 1],
    [3, 1],
    [5, 2],
  ])("never has more than half of %i slots, or the only one: %i", async (maxConcurrent, most) => {
    const { extras, asked } = slowSap({ bulkhead: { maxConcurrent, maxQueue: 9 } });
    const optional = Array.from({ length: 5 }, (_, n) => codeOf(extras.get(`/optional${n}`)));
    await settle();
    expect(asked).toHaveLength(most);
    for (const n of [0, 1, 2, 3, 4]) {
      asked[n]?.answer();
      await settle();
    }
    expect(await Promise.all(optional)).toEqual(Array(5).fill("OK"));
  });

  it("in a full queue is given up for another request", async () => {
    const { client, extras, asked } = slowSap({ bulkhead: { maxConcurrent: 1, maxQueue: 3 } });
    const now = codeOf(client.get("/now"));
    const optional = ["/optional1", "/optional2"].map((path) => codeOf(extras.get(path)));
    const others = ["/other1", "/other2", "/other3", "/other4"].map((path) => codeOf(client.get(path)));
    expect(await Promise.all(optional)).toEqual(["CONCURRENCY_LIMIT", "CONCURRENCY_LIMIT"]);
    // Now only others wait, and none of them is given up.
    expect(await others[3]).toBe("CONCURRENCY_LIMIT");
    expect(await codeOf(extras.get("/optional3"))).toBe("CONCURRENCY_LIMIT");
    for (const n of [0, 1, 2, 3]) {
      await settle();
      asked[n]?.answer();
    }
    expect(await Promise.all([now, ...others])).toEqual(["OK", "OK", "OK", "OK", "CONCURRENCY_LIMIT"]);
    expect(asked.map(({ path }) => path)).toEqual(["/now", "/other1", "/other2", "/other3"]);
  });
});
