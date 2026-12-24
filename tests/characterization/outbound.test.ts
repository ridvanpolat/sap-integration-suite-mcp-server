/**
 * tests/characterization/outbound.test.ts
 *
 * Golden snapshot of every tool's outbound SAP request(s) for generated and
 * documented inputs: HTTP method, full URL and request header names (values
 * are never recorded). OAuth2 token and CSRF handshake requests are cached per
 * client and therefore excluded from the per-case record; they are asserted by
 * the dedicated apiClient tests. Resource reads and prompt rendering are
 * captured as well, together with the result text (the response envelope).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { connectHarness, freezeNondeterminism, textOf, type ConnectedHarness } from "./harness.js";
import { generateCases, MANUAL_CASES, type ListedTool } from "./cases.js";
import {
  ADDED_TOOLS,
  compareWithGolden,
  EXPECTED_RECORD_CHANGES,
  type CaseRecord,
  type GoldenComparison,
} from "./normalize.js";
import { readGolden } from "./golden.js";

describe("Characterization: outbound requests per tool", () => {
  let h: ConnectedHarness;
  const usedPatterns = new Set<string>();

  /** Nothing differs unexpectedly, and everything that is expected to differ does. */
  function expectGolden({ mismatches, unchanged, used }: GoldenComparison): void {
    for (const pattern of used) usedPatterns.add(pattern);
    expect(mismatches).toEqual([]);
    expect(unchanged).toEqual([]);
  }

  beforeAll(async () => {
    h = await connectHarness();
  });

  afterAll(async () => {
    await h.close();
  });

  function drainApiRequests(): CaseRecord["requests"] {
    const requests = h.recorder.calls
      .filter((c) => c.kind === "api")
      .map((c) => ({ method: c.method, url: c.url, headers: c.headers }));
    h.recorder.calls.length = 0;
    return requests;
  }

  it("tool calls match the Phase 0 golden", async () => {
    freezeNondeterminism();
    const { tools } = await h.client.listTools();
    // Tools added after Phase 0 have no golden record; their requests are asserted by domain tests.
    const cases = [
      ...generateCases((tools as unknown as ListedTool[]).filter((t) => !(t.name in ADDED_TOOLS))),
      ...MANUAL_CASES,
    ];
    expect(cases.length).toBeGreaterThan(400);

    const records: CaseRecord[] = [];
    for (const c of cases) {
      h.recorder.calls.length = 0;
      const record: CaseRecord = { id: c.id, args: c.args, requests: [] };
      try {
        const result = await h.client.callTool({ name: c.tool, arguments: c.args });
        record.isError = result.isError === true;
        record.text = textOf(result);
      } catch (err) {
        record.protocolError = err instanceof Error ? err.message : String(err);
      }
      record.requests = drainApiRequests();
      records.push(record);
    }

    expectGolden(compareWithGolden(records, readGolden<CaseRecord[]>("tool-outbound.json")));
  });

  it("resource reads match the Phase 0 golden", async () => {
    freezeNondeterminism();
    const { resources } = await h.client.listResources();
    const records: CaseRecord[] = [];
    for (const r of resources) {
      h.recorder.calls.length = 0;
      const record: CaseRecord = { id: r.uri, requests: [] };
      try {
        const result = await h.client.readResource({ uri: r.uri });
        record.text = textOf(result);
      } catch (err) {
        record.protocolError = err instanceof Error ? err.message : String(err);
      }
      record.requests = drainApiRequests();
      records.push(record);
    }
    const comparison = compareWithGolden(records, readGolden<CaseRecord[]>("resource-outbound.json"));
    expectGolden(comparison);
    expect(comparison.changed).toEqual([]);
  });

  it("prompt rendering matches the Phase 0 golden", async () => {
    freezeNondeterminism();
    const { prompts } = await h.client.listPrompts();
    const records: CaseRecord[] = [];
    for (const p of prompts) {
      h.recorder.calls.length = 0;
      const args: Record<string, string> = {};
      for (const a of p.arguments ?? []) args[a.name] = `${a.name}-1`;
      const record: CaseRecord = { id: p.name, args, requests: [] };
      try {
        const result = await h.client.getPrompt({ name: p.name, arguments: args });
        record.text = result.messages
          .map((m) => (m.content.type === "text" ? m.content.text : `[${m.content.type}]`))
          .join("\n");
      } catch (err) {
        record.protocolError = err instanceof Error ? err.message : String(err);
      }
      record.requests = drainApiRequests();
      records.push(record);
    }
    const comparison = compareWithGolden(records, readGolden<CaseRecord[]>("prompt-render.json"));
    expectGolden(comparison);
    expect(comparison.changed).toEqual(["oc-troubleshoot-instance"]);
  });

  it("every expected change matches a record", () => {
    expect(Object.keys(EXPECTED_RECORD_CHANGES).filter((pattern) => !usedPatterns.has(pattern))).toEqual([]);
  });
});
