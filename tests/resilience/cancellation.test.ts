/**
 * tests/resilience/cancellation.test.ts
 *
 * End to end: cancelling an MCP tools/call (notifications/cancelled from the
 * client) aborts the in-flight SAP request (R4). The SAP endpoint is the local
 * stub server on 127.0.0.1, which reports the aborted connection.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { connectHarness, type ConnectedHarness } from "../characterization/harness.js";
import { startStubSap, type StubSap } from "../support/stub-sap.js";

let stub: StubSap;
let h: ConnectedHarness;

beforeAll(async () => {
  stub = await startStubSap();
  h = await connectHarness({ SAP_CPI_URL: stub.url, SAP_TIMEOUT_MS: "20000", LOG_LEVEL: "error" }, { realFetch: true });
});

afterAll(async () => {
  await h.close();
  await stub.close();
});

describe("R4: MCP cancellation reaches SAP", () => {
  it("aborts the upstream request when the client cancels the tool call", async () => {
    stub.route("GET", "/api/v1/IntegrationPackages", { kind: "stallBody" });
    const controller = new AbortController();
    const call = h.client.callTool(
      { name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages" } },
      undefined,
      { signal: controller.signal },
    );
    await expect.poll(() => stub.requests.length, { timeout: 5_000 }).toBeGreaterThan(0);
    controller.abort();
    await expect(call).rejects.toThrow();
    await expect.poll(() => stub.abortedRequests(), { timeout: 2_000 }).toBe(1);
  });
});
