/**
 * tests/setup/no-network.ts
 *
 * Global guard (registered via `setupFiles` in vitest.config.ts) that blocks
 * every outbound socket connection to a non-loopback host. Tests must stub SAP
 * with MSW, a stubbed `fetch`, or the local stub server in tests/support.
 *
 * A connection to a non-loopback host is refused before any DNS query, unless
 * the caller resolves the host with its own `lookup`: then every address that
 * lookup returns must be loopback. MSW 3 intercepts at the socket level and
 * connects an intercepted socket through `Socket.prototype.connect` with a
 * lookup that answers 127.0.0.1 and a handle that never connects; a request it
 * passes through uses the real DNS lookup and is refused here.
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

type LookupCallback = (error: Error | null, address?: unknown, family?: number) => void;
type Lookup = (hostname: string, options: unknown, callback: LookupCallback) => void;

interface ConnectTarget {
  host?: string;
  path?: string;
  lookup?: Lookup;
}

function resolveTarget(args: unknown[]): ConnectTarget {
  const first = args[0];
  if (Array.isArray(first)) {
    // Internal normalized form: [options, callback]
    return resolveTarget(first);
  }
  if (typeof first === "object" && first !== null) {
    const opts = first as { host?: unknown; path?: unknown; lookup?: unknown };
    return {
      host: typeof opts.host === "string" ? opts.host : undefined,
      path: typeof opts.path === "string" ? opts.path : undefined,
      lookup: typeof opts.lookup === "function" ? (opts.lookup as Lookup) : undefined,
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

function refuse(message: string): Error {
  networkViolations.push(message);
  return new Error(message);
}

/** Wraps the caller's lookup so that the socket can only connect to loopback addresses. */
function loopbackOnly(host: string, lookup: Lookup): Lookup {
  return (hostname, options, callback) => {
    lookup(hostname, options, (error, address, family) => {
      if (error) {
        callback(error);
        return;
      }
      const addresses = Array.isArray(address)
        ? address.map((entry) => String((entry as { address?: unknown }).address))
        : [String(address)];
      const outside = addresses.find((candidate) => !isLoopback(candidate));
      if (outside !== undefined) {
        callback(refuse(`[no-network] Outbound connection to "${host}" (${outside}) blocked in tests`));
        return;
      }
      callback(null, address, family);
    });
  };
}

/**
 * The connect arguments with the given lookup in place of the caller's. The array that
 * `net.connect()` passes carries Node's internal "normalized" symbol, which the copy keeps.
 */
function withLookup(args: unknown[], lookup: Lookup): unknown[] {
  const [first, ...rest] = args;
  const replaced = Array.isArray(first) ? withLookup(first, lookup) : { ...(first as object), lookup };
  return Object.assign([replaced, ...rest], symbolsOf(args));
}

function symbolsOf(value: object): Record<symbol, unknown> {
  const symbols: Record<symbol, unknown> = {};
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    symbols[symbol] = (value as Record<symbol, unknown>)[symbol];
  }
  return symbols;
}

const originalConnect = net.Socket.prototype.connect;

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- overloaded Node API
(net.Socket.prototype as any).connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
  const target = resolveTarget(args);
  let connectArgs = args;
  if (!target.path) {
    const host = target.host ?? "localhost";
    if (!isLoopback(host)) {
      if (target.lookup === undefined || net.isIP(host) !== 0) {
        throw refuse(`[no-network] Outbound connection to non-loopback host "${host}" blocked in tests`);
      }
      connectArgs = withLookup(args, loopbackOnly(host, target.lookup));
    }
  }
  return (originalConnect as (...a: unknown[]) => net.Socket).apply(this, connectArgs);
};

afterAll(() => {
  if (networkViolations.length > 0) {
    const unique = [...new Set(networkViolations)];
    networkViolations.length = 0;
    throw new Error(`Tests attempted non-loopback network access:\n${unique.join("\n")}`);
  }
});
