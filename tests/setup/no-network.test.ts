/**
 * tests/setup/no-network.test.ts
 *
 * Proves the global network guard works: a connection to a non-loopback host
 * is refused and recorded, while loopback connections stay available for the
 * local stub servers used by the integration tests. A host resolved by the
 * caller's own lookup (as MSW 3 does for intercepted sockets) may connect only
 * to loopback addresses.
 */

import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import net, { type AddressInfo, type LookupFunction } from "node:net";
import { networkViolations } from "./no-network.js";

/** A lookup that answers every host with one address, in both of Node's result forms. */
function lookupTo(address: string): LookupFunction {
  const family = net.isIPv6(address) ? 6 : 4;
  return (_host, options, callback) =>
    process.nextTick(() => (options.all ? callback(null, [{ address, family }]) : callback(null, address, family)));
}

describe("no-network test guard", () => {
  it("refuses a host that the caller's lookup resolves to a non-loopback address", async () => {
    const before = networkViolations.length;
    const socket = net.connect({ host: "sap.example.test", port: 443, lookup: lookupTo("10.1.2.3") });
    const error = await new Promise<Error>((resolve) => socket.once("error", resolve));
    socket.destroy();
    expect(error.message).toContain("[no-network]");
    expect(error.message).toContain("10.1.2.3");
    expect(networkViolations.length).toBe(before + 1);
    networkViolations.splice(before);
  });

  it("refuses a non-loopback IP address whatever lookup the caller passes", () => {
    const before = networkViolations.length;
    expect(() => net.connect({ host: "10.1.2.3", port: 443, lookup: lookupTo("127.0.0.1") })).toThrow("[no-network]");
    expect(networkViolations.length).toBe(before + 1);
    networkViolations.splice(before);
  });

  it("lets a host that the caller's lookup resolves to loopback connect", async () => {
    let accepted!: () => void;
    const acceptedConnection = new Promise<void>((resolve) => (accepted = resolve));
    const server = net.createServer((socket) => {
      accepted();
      socket.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const socket = net.connect({ host: "sap.example.test", port, lookup: lookupTo("127.0.0.1") });
      await Promise.all([
        new Promise<void>((resolve, reject) => {
          socket.once("connect", () => resolve());
          socket.once("error", reject);
        }),
        acceptedConnection,
      ]);
      socket.destroy();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("blocks outbound fetch to a non-loopback host and records the violation", async () => {
    const before = networkViolations.length;
    const error = await fetch("https://example.com/").then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(Error);
    const cause = (error as Error & { cause?: Error }).cause;
    expect(String(cause?.message ?? (error as Error).message)).toContain("[no-network]");
    expect(networkViolations.length).toBe(before + 1);
    // Clear the intentional violation so this file does not fail in afterAll.
    networkViolations.splice(before);
  });

  it("allows loopback connections", async () => {
    const server = createServer((_req, res) => res.end("ok"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      expect(await res.text()).toBe("ok");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
