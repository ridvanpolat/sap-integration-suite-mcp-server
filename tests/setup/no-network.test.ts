/**
 * tests/setup/no-network.test.ts
 *
 * Proves the global network guard works: a connection to a non-loopback host
 * is refused and recorded, while loopback connections stay available for the
 * local stub servers used by the integration tests.
 */

import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkViolations } from "./no-network.js";

describe("no-network test guard", () => {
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
