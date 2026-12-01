/**
 * tests/regression/explicit-config.test.ts
 *
 * Regression test for review finding N2: createServer({ config }) registered
 * domains from `config` while the domain clients silently read process.env.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createFetchRecorder } from "../characterization/harness.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("N2: createServer honours an explicitly passed configuration", () => {
  it("domain clients use the passed config, not process.env", async () => {
    vi.resetModules();
    const recorder = createFetchRecorder();
    vi.stubGlobal("fetch", recorder.fetchImpl);
    const env = (await import("../../src/config/env.js")) as { loadEnvConfig: () => Record<string, unknown> };
    const app = (await import("../../src/app.js")) as {
      createServer: (o: {
        config: unknown;
      }) => Promise<{ connect: (t: unknown) => Promise<void>; close: () => Promise<void> }>;
    };
    const base = env.loadEnvConfig();
    const config = { ...base, cpi: { url: "https://explicit-cpi.example.test" } };
    const server = await app.createServer({ config });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "n2", version: "1.0.0" });
    await client.connect(ct);
    try {
      const result = await client.callTool({
        name: "sap_cpi_query_entities",
        arguments: { entity: "IntegrationPackages" },
      });
      expect(result.isError).toBe(false);
      expect(recorder.calls.map((c) => new URL(c.url).host)).toContain("explicit-cpi.example.test");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
