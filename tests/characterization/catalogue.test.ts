/**
 * tests/characterization/catalogue.test.ts
 *
 * The MCP catalogue (tools/list, resources/list, prompts/list) with every
 * domain and the export tool enabled, compared with the immutable Phase 0
 * golden files. Annotations (added in Phase 1) are pinned by their own snapshot.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { connectHarness, type ConnectedHarness } from "./harness.js";
import {
  ADDED_TOOLS,
  EXPECTED_RECORD_CHANGES,
  JUSTIFIED_DIFFERENCES,
  normalizeTool,
  stableStringify,
  PUBLISHED_DIALECT,
  withoutDialect,
} from "./normalize.js";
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
    expect(tools.length).toBe(52);
    const golden = readGolden<Array<Record<string, unknown>>>("tools-list.json");
    const phase0 = tools.filter((t) => !(t.name in ADDED_TOOLS));
    expect(phase0.map((t) => normalizeTool(t as unknown as Record<string, unknown>))).toEqual(
      golden.map(normalizeTool),
    );
  });

  it("adds only the tools listed as justified additions", async () => {
    const { tools } = await h.client.listTools();
    const golden = readGolden<Array<{ name: string }>>("tools-list.json");
    const added = tools.filter((t) => !golden.some((g) => g.name === t.name)).map((t) => t.name);
    expect(added.sort()).toEqual(Object.keys(ADDED_TOOLS).sort());
  });

  it("sap_em_consume_message leaves messages in the queue by default (the only changed input schema)", async () => {
    const { tools } = await h.client.listTools();
    const golden = readGolden<Array<{ name: string; inputSchema: unknown }>>("tools-list.json");
    const phase0 = tools.filter((t) => !(t.name in ADDED_TOOLS));
    // Keyword for keyword: the order of keys carries no meaning in JSON Schema.
    const changed = phase0.filter((t) => {
      const before = golden.find((g) => g.name === t.name);
      return !isDeepStrictEqual(withoutDialect(before?.inputSchema), withoutDialect(t.inputSchema));
    });
    expect(changed.map((t) => t.name)).toEqual(["sap_em_consume_message"]);
    // "json-schema-dialect": the only other difference, and the same for every tool.
    expect([...new Set(tools.map((t) => t.inputSchema["$schema"]))]).toEqual([PUBLISHED_DIALECT]);
    // "tool-execution-field"
    expect(tools.filter((t) => t.execution !== undefined)).toEqual([]);
    const property = (changed[0]?.inputSchema.properties as Record<string, Record<string, unknown>>)["autoAcknowledge"];
    expect(property).toMatchObject({ type: "boolean", default: false });
    expect(property?.["description"]).toContain("defaults to false");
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
    for (const differenceId of Object.values(ADDED_TOOLS)) expect(ids.has(differenceId)).toBe(true);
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
