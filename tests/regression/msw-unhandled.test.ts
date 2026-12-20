/**
 * tests/regression/msw-unhandled.test.ts
 *
 * The MSW servers that stub SAP must refuse a request no handler matches. MSW 3 renamed the option
 * to `onUnhandledFrame` and ignores the 2.x name `onUnhandledRequest`: with the old name a request
 * without a handler only logs a warning and goes out to the network. The global guard
 * (tests/setup/no-network.ts) stops non-loopback hosts only, so a loopback stub would answer it.
 */

import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { setupServer } from "msw/node";
import { STRICT_MSW } from "../support/msw.js";

const TESTS = path.resolve(import.meta.dirname, "..");

describe("MSW servers in the tests", () => {
  it("refuse a request without a handler before it opens a connection", async () => {
    let connections = 0;
    const target = createServer((_req, res) => res.end("reached"));
    target.on("connection", () => (connections += 1));
    await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
    const { port } = target.address() as AddressInfo;
    const msw = setupServer();
    msw.listen(STRICT_MSW);
    try {
      const error = await fetch(`http://127.0.0.1:${port}/unhandled`).then(
        () => null,
        (err: unknown) => err as Error & { cause?: Error },
      );
      expect(error).toBeInstanceOf(Error);
      expect(String(error?.cause?.message)).toContain("[MSW]");
      expect(connections).toBe(0);
    } finally {
      msw.close();
      await new Promise<void>((resolve) => target.close(() => resolve()));
    }
  });

  it("all listen with the strict options", () => {
    const suites = readdirSync(TESTS, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts"))
      .map((file) => ({ file, source: readFileSync(path.join(TESTS, file), "utf8") }))
      .filter(({ source }) => source.includes('from "msw/node"'));
    expect(suites.length).toBeGreaterThanOrEqual(8);
    const loose = suites
      .filter(({ file }) => file !== path.join("regression", "msw-unhandled.test.ts"))
      .filter(({ source }) => !/\.listen\(STRICT_MSW\)/.test(source) || source.includes("onUnhandledRequest"))
      .map(({ file }) => file);
    expect(loose).toEqual([]);
  });
});
