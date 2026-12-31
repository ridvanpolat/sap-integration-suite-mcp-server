/**
 * tests/resilience/retryable-errors.test.ts
 *
 * ADR 0016: an error says whether the same call can be sent again. A failure that passes is retryable
 * for a call that reads. For a change it is so only when SAP carried nothing out.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

const READ = ["sap_cpi_manage_package", { action: "get", packageId: "P1" }] as const;
const CHANGE = ["sap_cpi_manage_package", { action: "create", packageId: "P1", name: "Orders" }] as const;
/** Marked as idempotent: a second deployment does the same as the first. */
const UNDEPLOY = ["sap_cpi_manage_runtime_artifact", { action: "undeploy", artifactId: "Orders" }] as const;

async function start(answer: StubResponder, env: Record<string, string> = {}) {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, SAP_RETRY_MAX_ATTEMPTS: "1", ...env });
  captureStderr();
  h.recorder.respondWith(answer);
}

async function errorOf([name, args]: readonly [string, Record<string, unknown>]) {
  const { isError, structuredContent } = await h!.client.callTool({ name, arguments: args });
  expect(isError).toBe(true);
  const {
    source: _source,
    untrusted: _untrusted,
    message: _message,
    ...error
  } = structuredContent as object as Record<string, unknown>;
  return error;
}

const answer = (status: number, headers: Record<string, string> = {}): StubResponder => {
  return () => Response.json({ error: { message: { value: "Refused" } } }, { status, headers });
};
const failure = (error: Error): StubResponder => {
  return () => {
    throw error;
  };
};

describe("SAP's answers", () => {
  it.each<[number, string, boolean, boolean]>([
    [400, "UPSTREAM_BAD_REQUEST", false, false],
    [401, "UPSTREAM_UNAUTHORIZED", false, false],
    [403, "UPSTREAM_FORBIDDEN", false, false],
    [404, "UPSTREAM_NOT_FOUND", false, false],
    [409, "UPSTREAM_CONFLICT", false, false],
    [429, "UPSTREAM_RATE_LIMITED", true, true],
    [500, "UPSTREAM_ERROR", false, false],
    [502, "UPSTREAM_UNAVAILABLE", true, false],
    [503, "UPSTREAM_UNAVAILABLE", true, false],
    [504, "UPSTREAM_UNAVAILABLE", true, false],
  ])("%i: %s, retryable %s for a read and %s for a change", async (status, error_code, read, change) => {
    await start(answer(status), { SAP_CIRCUIT_FAILURE_THRESHOLD: "0" });
    expect(await errorOf(READ)).toEqual({ error_code, retryable: read });
    // A 429 pauses the service for a second; the next call waits that long.
    expect(await errorOf(CHANGE)).toEqual({ error_code, retryable: change });
    expect(await errorOf(UNDEPLOY)).toEqual({ error_code, retryable: change });
  });

  it("says when to try again, if SAP does, and only if it makes sense", async () => {
    await start(answer(503, { "retry-after": "7" }));
    expect(await errorOf(READ)).toEqual({
      error_code: "UPSTREAM_UNAVAILABLE",
      retryable: true,
      retry_after_seconds: 7,
    });
    expect(await errorOf(CHANGE)).toEqual({ error_code: "UPSTREAM_UNAVAILABLE", retryable: false });
  });

  it("lets a change that SAP refused with 429 be sent again after the pause", async () => {
    await start(answer(429, { "retry-after": "45" }));
    const refused = { error_code: "UPSTREAM_RATE_LIMITED", retryable: true };
    expect(await errorOf(CHANGE)).toEqual({ ...refused, retry_after_seconds: 45 });
    // The pause is longer than a call may take, so the next one isn't sent at all.
    const sent = h!.recorder.calls.length;
    expect(await errorOf(CHANGE)).toEqual({ ...refused, retry_after_seconds: expect.toBeOneOf([44, 45]) as number });
    expect(h!.recorder.calls).toHaveLength(sent);
  });
});

describe("a request without an answer", () => {
  it("is retryable for a read, but not for a change: SAP may have carried it out", async () => {
    await start(failure(new TypeError("fetch failed")));
    expect(await errorOf(READ)).toEqual({ error_code: "UPSTREAM_NETWORK_ERROR", retryable: true });
    expect(await errorOf(CHANGE)).toEqual({ error_code: "UPSTREAM_NETWORK_ERROR", retryable: false });
    expect(await errorOf(UNDEPLOY)).toEqual({ error_code: "UPSTREAM_NETWORK_ERROR", retryable: false });
  });

  it("is retryable for a change that never left the server", async () => {
    // The token request fails, so the change is not sent.
    const env = { ...CHARACTERIZATION_ENV, SAP_RETRY_MAX_ATTEMPTS: "1" };
    h = await connectHarness(env);
    captureStderr();
    vi.stubGlobal("fetch", (url: string | URL | Request) =>
      Promise.reject(new TypeError(`fetch failed for ${url instanceof Request ? url.url : url.toString()}`)),
    );
    expect(await errorOf(CHANGE)).toEqual({ error_code: "UPSTREAM_NETWORK_ERROR", retryable: true });
  });
});

describe("the server's own limits", () => {
  it("an open circuit names the end of its pause, also for a change", async () => {
    await start(answer(503), { SAP_CIRCUIT_FAILURE_THRESHOLD: "2", SAP_CIRCUIT_RESET_MS: "20000" });
    await errorOf(READ);
    await errorOf(READ);
    const sent = h!.recorder.calls.length;
    const open = {
      error_code: "UPSTREAM_UNAVAILABLE",
      retryable: true,
      retry_after_seconds: expect.toBeOneOf([19, 20]) as number,
    };
    expect(await errorOf(READ)).toEqual(open);
    expect(await errorOf(CHANGE)).toEqual(open);
    expect(h!.recorder.calls).toHaveLength(sent);
  });

  it("a used-up request rate names the next free slot", async () => {
    await start(() => undefined, { SAP_RATE_LIMIT_PER_MINUTE: "1", SAP_RATE_LIMIT_BURST: "1", SAP_TIMEOUT_MS: "1000" });
    await h!.client.callTool({ name: READ[0], arguments: READ[1] });
    expect(await errorOf(CHANGE)).toEqual({
      error_code: "RATE_LIMITED",
      retryable: true,
      retry_after_seconds: expect.toBeOneOf([59, 60]) as number,
    });
  });
});

describe("a call with two changes", () => {
  it("isn't retryable once the first is done, even if the second was refused", async () => {
    // Consuming delivers the message; the acknowledgement that follows is throttled.
    await start(({ url }) =>
      url.pathname.endsWith("/acknowledgement")
        ? Response.json({}, { status: 429, headers: { "retry-after": "1" } })
        : new Response("{}", { headers: { "content-type": "application/json", "x-message-id": "m1" } }),
    );
    const { isError, structuredContent } = await h!.client.callTool({
      name: "sap_em_consume_message",
      arguments: { queueName: "orders", autoAcknowledge: true },
    });
    // The tool reports a failed acknowledgement in its result, so nothing asks the caller to consume again.
    expect(isError && (structuredContent as { retryable: boolean }).retryable).not.toBe(true);
  });
});
