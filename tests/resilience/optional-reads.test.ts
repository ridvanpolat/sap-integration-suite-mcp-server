/**
 * tests/resilience/optional-reads.test.ts
 *
 * Reads that a call can do without (docs/adr/0024, section 3), such as those around a deployment. When they fail, they
 * must neither hold up nor stop the request that matters.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient, OptionalReads, SapApiError, type ApiClientOptions } from "../../src/core/apiClient.js";

const PATH = "/api/v1/IntegrationPackages";

/** SAP that answers with one status after the other, and with the last one from then on. */
function sapWith(statuses: readonly number[], options: Partial<ApiClientOptions> = {}) {
  const left = [...statuses];
  const fetch = vi.fn(() => {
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

const codeOf = (reading: Promise<unknown>) =>
  reading.then(
    () => "OK",
    (error: unknown) => (error instanceof SapApiError ? error.code : String(error)),
  );

afterEach(() => vi.useRealTimers());

describe("a read that a call can do without", () => {
  it("is sent once, when any other one is sent three times", async () => {
    const { client, extras, fetch } = sapWith([503]);
    expect(await codeOf(extras.get(PATH))).toBe("UPSTREAM_UNAVAILABLE");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await codeOf(client.get(PATH))).toBe("UPSTREAM_UNAVAILABLE");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("opens no circuit, however often it fails", async () => {
    const { client, extras } = sapWith([500, 500, 500, 500, 200]);
    for (const _ of [1, 2, 3, 4]) expect(await codeOf(extras.get(PATH))).toBe("UPSTREAM_ERROR");
    expect(client.circuitState).toBe("closed");
    expect(await codeOf(client.post(PATH, {}))).toBe("OK");
  });

  it("isn't sent while the circuit is open, and leaves the one trial afterwards to the request that matters", async () => {
    vi.useFakeTimers();
    const { client, extras, fetch } = sapWith([500, 500, 500, 200]);
    for (const _ of [1, 2]) await codeOf(client.post(PATH, {}));
    expect(client.circuitState).toBe("open");
    expect(await codeOf(extras.get(PATH))).toBe("UPSTREAM_UNAVAILABLE");
    expect(fetch).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(client.circuitState).toBe("half_open");
    // It fails, and that decides nothing.
    expect(await codeOf(extras.get(PATH))).toBe("UPSTREAM_ERROR");
    expect(client.circuitState).toBe("half_open");
    // Two at the same time: only one of two others would be sent.
    const both = [codeOf(extras.get(PATH)), codeOf(client.post(PATH, {}))];
    expect(await Promise.all(both)).toEqual(["OK", "OK"]);
    expect(client.circuitState).toBe("closed");
  });

  it("decides nothing either when it fails during that trial", async () => {
    vi.useFakeTimers();
    const { client, extras, fetch } = sapWith([500]);
    for (const _ of [1, 2]) await codeOf(client.post(PATH, {}));
    await vi.advanceTimersByTimeAsync(60_000);
    let answer: (response: Response) => void = () => undefined;
    fetch.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const trial = codeOf(client.post(PATH, {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(await codeOf(extras.get(PATH))).toBe("UPSTREAM_ERROR");
    expect(client.circuitState).toBe("half_open");
    // The trial still has the only place.
    expect(await codeOf(client.post(PATH, {}))).toBe("UPSTREAM_UNAVAILABLE");
    answer(Response.json({ d: {} }));
    expect(await trial).toBe("OK");
    expect(client.circuitState).toBe("closed");
  });

  it.each([
    [30_000, 10_000],
    [4_000, 4_000],
  ])("waits for 10 seconds at most: a limit of %i ms becomes %i", async (timeoutMs, expected) => {
    vi.useFakeTimers();
    const { extras } = sapWith([], { timeoutMs, fetch: () => new Promise(() => undefined) });
    let code: string | undefined;
    void codeOf(extras.get(PATH)).then((found) => (code = found));
    await vi.advanceTimersByTimeAsync(expected - 1);
    expect(code).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(code).toBe("UPSTREAM_TIMEOUT");
  });
});
