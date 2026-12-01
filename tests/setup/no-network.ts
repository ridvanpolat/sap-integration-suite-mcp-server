/**
 * tests/setup/no-network.ts
 *
 * Global guard (registered via `setupFiles` in vitest.config.ts) that blocks
 * every outbound socket connection to a non-loopback host. Tests must stub SAP
 * with MSW, a stubbed `fetch`, or the local stub server in tests/support.
 *
 * The guard records each violation and fails the test file in `afterAll`, so a
 * blocked connection cannot be swallowed by code that converts network errors
 * into tool error results.
 */

import net from "node:net";
import { afterAll } from "vitest";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export const networkViolations: string[] = [];

function isLoopback(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  return LOOPBACK_HOSTS.has(bare) || bare.startsWith("127.");
}

interface ConnectTarget {
  host?: string;
  path?: string;
}

function resolveTarget(args: unknown[]): ConnectTarget {
  const first = args[0];
  if (Array.isArray(first)) {
    // Internal normalized form: [options, callback]
    return resolveTarget(first);
  }
  if (typeof first === "object" && first !== null) {
    const opts = first as { host?: unknown; path?: unknown };
    return {
      host: typeof opts.host === "string" ? opts.host : undefined,
      path: typeof opts.path === "string" ? opts.path : undefined,
    };
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
    return { host: typeof args[1] === "string" ? args[1] : "localhost" };
  }
  if (typeof first === "string") {
    return { path: first };
  }
  return {};
}

const originalConnect = net.Socket.prototype.connect;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- overloaded Node API
(net.Socket.prototype as any).connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
  const target = resolveTarget(args);
  if (!target.path) {
    const host = target.host ?? "localhost";
    if (!isLoopback(host)) {
      const message = `[no-network] Outbound connection to non-loopback host "${host}" blocked in tests`;
      networkViolations.push(message);
      throw new Error(message);
    }
  }
  return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, args);
};

afterAll(() => {
  if (networkViolations.length > 0) {
    const unique = [...new Set(networkViolations)];
    networkViolations.length = 0;
    throw new Error(`Tests attempted non-loopback network access:\n${unique.join("\n")}`);
  }
});
