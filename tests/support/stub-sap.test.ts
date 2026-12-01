/**
 * tests/support/stub-sap.test.ts
 *
 * Self-test of the local stub SAP server so fault-injection tests can rely on
 * each behaviour.
 */

import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { startStubSap, type StubSap } from "./stub-sap.js";

describe("stub SAP server", () => {
  let stub: StubSap;

  beforeAll(async () => {
    stub = await startStubSap();
  });
  afterEach(() => stub.reset());
  afterAll(async () => {
    await stub.close();
  });

  it("serves OAuth2 tokens and CSRF handshakes", async () => {
    const token = await fetch(`${stub.url}/oauth/token`, { method: "POST" }).then((r) => r.json());
    expect(token).toMatchObject({ access_token: "stub-token-1", expires_in: 3600 });
    const csrf = await fetch(`${stub.url}/api/v1/`, { method: "HEAD", headers: { "X-CSRF-Token": "Fetch" } });
    expect(csrf.headers.get("x-csrf-token")).toBe("stub-csrf-token");
    expect(stub.tokenRequests()).toBe(1);
  });

  it("plays programmed behaviours in sequence and repeats the last one", async () => {
    stub.route(
      "GET",
      "/api/v1/X",
      { kind: "retryAfter", status: 429, seconds: 1 },
      { kind: "json", body: { ok: true } },
    );
    const first = await fetch(`${stub.url}/api/v1/X`);
    expect(first.status).toBe(429);
    expect(first.headers.get("retry-after")).toBe("1");
    expect(await fetch(`${stub.url}/api/v1/X`).then((r) => r.json())).toEqual({ ok: true });
    expect(await fetch(`${stub.url}/api/v1/X`).then((r) => r.json())).toEqual({ ok: true });
  });

  it("returns malformed JSON and oversized bodies", async () => {
    stub.route("GET", "/bad", { kind: "malformedJson" });
    await expect(fetch(`${stub.url}/bad`).then((r) => r.json())).rejects.toThrow();
    stub.route("GET", "/big", { kind: "oversized", bytes: 50_000 });
    const big = await fetch(`${stub.url}/big`);
    expect(Number(big.headers.get("content-length"))).toBeGreaterThan(40_000);
    await big.arrayBuffer();
  });

  it("stalls a body after sending headers", async () => {
    stub.route("GET", "/stall", { kind: "stallBody" });
    const res = await fetch(`${stub.url}/stall`);
    expect(res.status).toBe(200);
    const outcome = await Promise.race([
      res.text().then(() => "completed"),
      new Promise((resolve) => setTimeout(() => resolve("stalled"), 300)),
    ]);
    expect(outcome).toBe("stalled");
    await res.body?.cancel().catch(() => undefined);
  });

  it("resets the connection", async () => {
    stub.route("GET", "/reset", { kind: "reset" });
    await expect(fetch(`${stub.url}/reset`)).rejects.toThrow();
  });
});
