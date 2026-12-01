/**
 * tests/characterization/catalogue.test.ts
 *
 * The MCP catalogue (tools/list, resources/list, prompts/list) with every
 * domain and the export tool enabled, compared with the immutable Phase 0
 * golden files. Annotations (added in Phase 1) are pinned by their own snapshot.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "node:path";
import { connectHarness, type ConnectedHarness } from "./harness.js";
import { EXPECTED_RECORD_CHANGES, JUSTIFIED_DIFFERENCES, normalizeTool, stableStringify } from "./normalize.js";
import { GOLDEN_ROOT, readGolden } from "./golden.js";

describe("Characterization: MCP catalogue", () => {
  let h: ConnectedHarness;

  beforeAll(async () => {
    h = await connectHarness();
  });

  afterAll(async () => {
    await h.close();
  });

  it("tools/list matches the Phase 0 golden (names, descriptions, input schemas)", async () => {
    const { tools } = await h.client.listTools();
    expect(tools.length).toBe(46);
    const golden = readGolden<Array<Record<string, unknown>>>("tools-list.json");
    expect(tools.map((t) => normalizeTool(t as unknown as Record<string, unknown>))).toEqual(golden.map(normalizeTool));
  });

  it("tool annotations match the Phase 1 snapshot", async () => {
    const { tools } = await h.client.listTools();
    const annotations = tools.map((t) => ({ name: t.name, annotations: t.annotations }));
    await expect(stableStringify(annotations)).toMatchFileSnapshot(
      path.join(GOLDEN_ROOT, "phase1", "tool-annotations.json"),
    );
  });

  it("resources/list matches the Phase 0 golden", async () => {
    const { resources } = await h.client.listResources();
    expect(resources.length).toBe(21);
    expect(resources).toEqual(readGolden("resources-list.json"));
  });

  it("every intended difference from Phase 0 is justified and asserted elsewhere", () => {
    const ids = new Set(JUSTIFIED_DIFFERENCES.map((d) => d.id));
    expect(ids.size).toBe(JUSTIFIED_DIFFERENCES.length);
    for (const differenceId of Object.values(EXPECTED_RECORD_CHANGES)) expect(ids.has(differenceId)).toBe(true);
    for (const d of JUSTIFIED_DIFFERENCES) {
      expect(d.justification.length).toBeGreaterThan(20);
      expect(d.assertedBy).toMatch(/^tests\//);
    }
  });

  it("prompts/list matches the Phase 0 golden", async () => {
    const { prompts } = await h.client.listPrompts();
    expect(prompts.length).toBe(17);
    expect(prompts).toEqual(readGolden("prompts-list.json"));
  });
});
