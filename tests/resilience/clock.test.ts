/**
 * tests/resilience/clock.test.ts
 *
 * A machine that starts with a wrong time sets its system clock back as soon as it knows better. Whatever
 * waits for a number of seconds must not wait until that clock has caught up.
 */

import express, { type Express } from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer } from "../../src/app.js";
import { parseHttpConfig } from "../../src/config/http.js";
import { CircuitBreaker, RateLimiter } from "../../src/core/http/resilience.js";
import { createRateLimiter } from "../../src/transports/http/security.js";
import { createStreamableHttpApp } from "../../src/transports/http/streamable-app.js";

const HOUR_MS = 3_600_000;
const setBack = () => vi.setSystemTime(Date.now() - HOUR_MS);

let server: Server | undefined;
async function listen(app: Express): Promise<string> {
  const started = app.listen(0, "127.0.0.1");
  server = started;
  await new Promise((resolve) => started.once("listening", resolve));
  return `http://127.0.0.1:${(started.address() as AddressInfo).port}`;
}

afterEach(() => {
  vi.useRealTimers();
  server?.close();
  server = undefined;
});

describe("after the system clock was set back by an hour", () => {
  beforeEach(() => vi.useFakeTimers());

  it("a new request to SAP waits for its slot, no longer", async () => {
    const limiter = new RateLimiter({ perMinute: 60, burst: 1, maxWaitMs: 5_000 });
    await limiter.acquire();
    setBack();
    const next = limiter.acquire().then(
      () => "sent",
      (err: unknown) => (err as Error).message,
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await next).toBe("sent");
  });

  it("a pause that SAP asked for ends in time", async () => {
    const limiter = new RateLimiter({ perMinute: 0, burst: 1, maxWaitMs: 5_000 });
    limiter.pause(2_000);
    setBack();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(limiter.acquire()).resolves.toBeUndefined();
  });

  it("an open circuit lets a request through in time", async () => {
    const breaker = new CircuitBreaker({ failureThreshold: 1, resetMs: 30_000 });
    breaker.onFailure();
    setBack();
    expect(breaker.retryInMs()).toBe(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(breaker.tryAcquire()).toBe(true);
  });
});

it("a client that has used up its requests can go on a minute later", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance"] });
  const app = express().use(createRateLimiter(1).middleware);
  app.get("/", (_req, res) => void res.sendStatus(204));
  const url = await listen(app);
  expect((await fetch(url)).status).toBe(204);
  setBack();
  const refused = await fetch(url);
  expect(refused.status).toBe(429);
  expect(Number(refused.headers.get("retry-after"))).toBe(60);
  vi.advanceTimersByTime(60_000);
  expect((await fetch(url)).status).toBe(204);
});

it("a session is closed half an hour after its last use, no later and no earlier", async () => {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval"] });
  const http = parseHttpConfig({ MCP_ALLOW_UNAUTHENTICATED: "true" }, 0);
  const { app, sessions, close } = createStreamableHttpApp({ http, createSessionServer: () => createServer() });
  try {
    const url = `${await listen(app)}/mcp`;
    const send = async (method: string, params: object, session?: string) => {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(session && { "mcp-session-id": session }),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      expect(res.status).toBe(200);
      await res.text();
      return res.headers.get("mcp-session-id") ?? undefined;
    };
    const minutes = (count: number) => vi.advanceTimersByTime(count * 60_000);
    const open = () => [...sessions.values()].map(({ id }) => id);
    const clientInfo = { name: "clock-test", version: "1" };
    const initialize = () => send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo });
    const [abandoned, used] = [await initialize(), await initialize()];
    minutes(10);
    await send("ping", {}, used);
    // The server notices the end of its answer a moment later than the client.
    await vi.waitFor(() => expect([...sessions.values()].every(({ openRequests }) => openRequests === 0)).toBe(true));
    expect(http.sessionIdleMs).toBe(30 * 60_000);
    setBack();
    minutes(20);
    expect(open()).toEqual([abandoned, used]);
    minutes(1);
    expect(open()).toEqual([used]);
    minutes(9);
    expect(open()).toEqual([used]);
    minutes(1);
    expect(open()).toEqual([]);
  } finally {
    await close();
  }
});
