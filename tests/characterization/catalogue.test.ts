/**
 * tests/characterization/catalogue.test.ts
 *
 * The MCP catalogue (tools/list, resources/list, prompts/list) with every
 * domain and the opt-in tools enabled, compared with the immutable Phase 0
 * golden files. Annotations (added in Phase 1) are pinned by their own snapshot.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { connectHarness, type ConnectedHarness } from "./harness.js";
import {
  ADDED_LIMITS,
  ADDED_OUTPUT_SCHEMAS,
  ADDED_PARAMETERS,
  DROPPED_DEFAULTS,
  ADDED_TOOLS,
  comparableSchema,
  EXPECTED_RECORD_CHANGES,
  EXTENDED_ENUMS,
  JUSTIFIED_DIFFERENCES,
  normalizeTool,
  stableStringify,
  PUBLISHED_DIALECT,
  REWORDED_PARAMETERS,
  REWORDED_TOOLS,
  withoutLimit,
} from "./normalize.js";
import { GOLDEN_ROOT, readGolden } from "./golden.js";

interface GoldenSchema {
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
}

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
    expect(tools.length).toBe(59);
    const golden = readGolden<Array<Record<string, unknown>>>("tools-list.json");
    const phase0 = tools.filter((t) => !(t.name in ADDED_TOOLS));
    expect(phase0.map((t) => normalizeTool(t))).toEqual(golden.map(normalizeTool));
  });

  it("adds only the tools listed as justified additions", async () => {
    const { tools } = await h.client.listTools();
    const golden = readGolden<Array<{ name: string }>>("tools-list.json");
    const added = tools.filter((t) => !golden.some((g) => g.name === t.name)).map((t) => t.name);
    expect(added.sort()).toEqual(Object.keys(ADDED_TOOLS).sort());
  });

  it("describes only the tools in other words that are listed", async () => {
    const { tools } = await h.client.listTools();
    const golden = readGolden<Array<{ name: string; description: string }>>("tools-list.json");
    const reworded = golden.filter((g) => tools.find((t) => t.name === g.name)?.description !== g.description);
    expect(reworded.map(({ name }) => name)).toEqual(Object.keys(REWORDED_TOOLS));
  });

  it("declares an output schema for a tool of Phase 0 only as listed", async () => {
    const { tools } = await h.client.listTools();
    const declared = tools.filter((t) => t.outputSchema && !(t.name in ADDED_TOOLS)).map((t) => t.name);
    expect(declared.sort()).toEqual(Object.keys(ADDED_OUTPUT_SCHEMAS).sort());
  });

  it("changes parameters only as declared: additions are optional, enums only grow, rewordings change nothing but the text", async () => {
    const { tools } = await h.client.listTools();
    const golden = readGolden<Array<{ name: string; inputSchema: GoldenSchema }>>("tools-list.json");
    const schemas = (tool: string) => ({
      now: tools.find((t) => t.name === tool)?.inputSchema as GoldenSchema,
      before: golden.find((g) => g.name === tool)?.inputSchema as GoldenSchema,
    });
    for (const [tool, parameters] of Object.entries(ADDED_PARAMETERS)) {
      const { now, before } = schemas(tool);
      for (const name of Object.keys(parameters)) {
        expect(now.properties[name], `${tool}.${name}`).toBeDefined();
        expect(before.properties[name], `${tool}.${name}`).toBeUndefined();
        expect(now.required ?? [], `${tool}.${name}`).not.toContain(name);
      }
    }
    for (const [tool, parameters] of Object.entries(REWORDED_PARAMETERS)) {
      const { now, before } = schemas(tool);
      for (const name of Object.keys(parameters)) {
        const [a, b] = [withoutLimit(tool, name, now.properties[name]), before.properties[name]];
        expect(a["description"], `${tool}.${name}`).not.toBe(b?.["description"]);
        const { default: dropped, ...rest } = b ?? {};
        const isDropped = Boolean(DROPPED_DEFAULTS[tool]?.[name]);
        expect({ ...a, description: "" }, `${tool}.${name}`).toEqual({ ...(isDropped ? rest : b), description: "" });
        if (isDropped) expect(dropped, `${tool}.${name}`).toBeDefined();
      }
    }
    for (const [tool, parameters] of Object.entries(DROPPED_DEFAULTS)) {
      expect(Object.keys(REWORDED_PARAMETERS[tool] ?? {})).toEqual(expect.arrayContaining(Object.keys(parameters)));
    }
    for (const [tool, parameters] of Object.entries(ADDED_LIMITS)) {
      const { now, before } = schemas(tool);
      for (const name of Object.keys(parameters)) {
        const [a, b] = [now.properties[name], before.properties[name]];
        expect(a?.[a["type"] === "array" ? "maxItems" : "maxProperties"], `${tool}.${name}`).toBe(10_000);
        expect(withoutLimit(tool, name, b), `${tool}.${name}`).toEqual(b);
      }
    }
    for (const [tool, parameters] of Object.entries(EXTENDED_ENUMS)) {
      const { now, before } = schemas(tool);
      for (const [name, { values }] of Object.entries(parameters)) {
        const known = before.properties[name]?.["enum"] as string[];
        expect(now.properties[name]?.["enum"], `${tool}.${name}`).toEqual([...known, ...values]);
      }
    }
  });

  it("three tools take the same optional messageFilter, which is closed (ADR 0027)", async () => {
    const { tools } = await h.client.listTools();
    const having = tools.filter(({ inputSchema }) => "messageFilter" in (inputSchema.properties ?? {}));
    expect(having.map(({ name }) => name).sort()).toEqual([
      "sap_cpi_find_messages_by_business_key",
      "sap_cpi_get_process_health",
      "sap_cpi_summarize_failures",
    ]);
    const text = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
    const described = { description: expect.any(String) as string };
    for (const { inputSchema } of having) {
      expect(inputSchema.required ?? []).not.toContain("messageFilter");
      expect(inputSchema.properties?.["messageFilter"]).toEqual({
        type: "object",
        additionalProperties: false,
        properties: {
          sender: { ...text(512), ...described },
          receiver: { ...text(512), ...described },
          applicationMessageType: { ...text(512), ...described },
          customHeader: {
            type: "object",
            additionalProperties: false,
            required: ["name", "value"],
            properties: {
              name: { ...text(200), pattern: "^[^']+$", ...described },
              value: { ...text(512), pattern: "^[^']+$", ...described },
            },
            ...described,
          },
        },
        ...described,
      });
    }
  });

  it("sap_em_consume_message leaves messages in the queue by default (the only changed default or type)", async () => {
    const { tools } = await h.client.listTools();
    const golden = readGolden<Array<{ name: string; inputSchema: unknown }>>("tools-list.json");
    const phase0 = tools.filter((t) => !(t.name in ADDED_TOOLS));
    // Keyword for keyword: the order of keys carries no meaning in JSON Schema.
    const changed = phase0.filter((t) => {
      const before = golden.find((g) => g.name === t.name);
      return !isDeepStrictEqual(comparableSchema(t.name, before?.inputSchema), comparableSchema(t.name, t.inputSchema));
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
    for (const differenceId of Object.values({ ...ADDED_TOOLS, ...REWORDED_TOOLS, ...ADDED_OUTPUT_SCHEMAS })) {
      expect(ids.has(differenceId)).toBe(true);
    }
    for (const parameters of [ADDED_PARAMETERS, ADDED_LIMITS, REWORDED_PARAMETERS, DROPPED_DEFAULTS].flatMap(
      Object.values,
    )) {
      for (const differenceId of Object.values(parameters as object))
        expect(ids.has(differenceId as string)).toBe(true);
    }
    for (const parameters of Object.values(EXTENDED_ENUMS)) {
      for (const { difference } of Object.values(parameters)) expect(ids.has(difference)).toBe(true);
    }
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
