/**
 * tests/resilience/limits.test.ts
 *
 * R5: model-facing results are capped in bytes (MCP_MAX_RESULT_BYTES).
 * R3: concurrent tool calls per session are bounded (MCP_MAX_CONCURRENT_TOOL_CALLS).
 */

import { describe, it, expect, afterEach } from "vitest";
import { connectHarness, CHARACTERIZATION_ENV, textOf, type ConnectedHarness } from "../characterization/harness.js";
import { DEFAULT_TOOL_POLICY, defineTool, runToolCall } from "../../src/core/tools.js";
import { Bulkhead } from "../../src/core/http/resilience.js";
import type { SapApiClient } from "../../src/core/apiClient.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe("R5: result byte cap", () => {
  it("truncates a large result and explains how to narrow it", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_MAX_RESULT_BYTES: "4096" });
    h.recorder.respondWith(() => Response.json({ d: { Id: "P1", Description: "x".repeat(50_000) } }));
    const result = await h.client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "get", packageId: "P1" },
    });
    const text = textOf(result as { content?: unknown });
    expect(result.isError).toBe(false);
    expect(text).toContain("[Note: Result truncated at 4096 bytes");
    expect(Buffer.byteLength(text, "utf8")).toBeLessThan(4096 + 300);
  });

  it("leaves results under the cap untouched", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_MAX_RESULT_BYTES: "4096" });
    h.recorder.respondWith(() => Response.json({ d: { Id: "P1" } }));
    const result = await h.client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "get", packageId: "P1" },
    });
    expect(textOf(result as { content?: unknown })).toBe(JSON.stringify({ Id: "P1" }, null, 2));
  });
});

describe("R3: per-session concurrency", () => {
  it("rejects tool calls beyond the session limit with CONCURRENCY_LIMIT", async () => {
    let releaseFirst: () => void = () => undefined;
    const blocker = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const tool = defineTool({
      name: "slow",
      description: "slow tool",
      inputSchema: {},
      access: { level: "read" },
      handler: async () => {
        await blocker;
        return { content: [{ type: "text" as const, text: "done" }] };
      },
    });
    const policy = { ...DEFAULT_TOOL_POLICY, concurrency: new Bulkhead(1, 0) };
    const deps = { resolveClient: () => ({}) as SapApiClient, policy };
    const first = runToolCall(tool, {}, {}, deps);
    const second = await runToolCall(tool, {}, {}, deps);
    expect(second.isError).toBe(true);
    expect(JSON.stringify(second.content)).toContain("CONCURRENCY_LIMIT");
    releaseFirst();
    expect((await first).isError).toBeUndefined();
    // The slot is released after completion.
    const third = runToolCall(tool, {}, {}, deps);
    releaseFirst();
    expect((await third).content).toEqual([{ type: "text", text: "done" }]);
  });
});
