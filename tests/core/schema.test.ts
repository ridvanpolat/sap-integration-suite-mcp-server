/**
 * tests/core/schema.test.ts
 *
 * The input schema a tool publishes (src/core/schema.ts, docs/adr/0012): generated from the Zod
 * declaration, but with the shape clients have seen since 1.x. The SDK's default conversion would
 * open every object, add the safe-integer range to integers and constrain the keys of free-form
 * objects.
 */

import { describe, it, expect } from "vitest";
import { z } from "zod";
import { McpServer, InMemoryTransport } from "@modelcontextprotocol/server";
import { Client } from "@modelcontextprotocol/client";
import { listOf, mapOf, MAX_ENTRIES, publishedInputSchema, toolInputSchema } from "../../src/core/schema.js";
import { connectHarness } from "../characterization/harness.js";

const SHAPE = {
  action: z.enum(["list", "get"]).describe("What to do"),
  top: z.number().int().min(1).max(50).optional().describe("Page size"),
  skip: z.number().int().min(0).optional(),
  offset: z.number().int().optional(),
  ratio: z.number().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  options: z.object({ flag: z.boolean().default(false) }).optional(),
  items: z.array(z.object({ id: z.string() })).optional(),
};

describe("published input schema", () => {
  const schema = publishedInputSchema(z.object(SHAPE));
  const properties = schema["properties"] as Record<string, Record<string, unknown>>;

  it("names the JSON Schema 2020-12 dialect", () => {
    expect(schema["$schema"]).toBe("https://json-schema.org/draft/2020-12/schema");
  });

  it("closes every object, nested ones included", () => {
    expect(schema).toMatchObject({ type: "object", additionalProperties: false, required: ["action"] });
    expect(properties["options"]).toMatchObject({ type: "object", additionalProperties: false });
    expect(properties["items"]).toMatchObject({ items: { type: "object", additionalProperties: false } });
  });

  it("leaves free-form objects open and without a constraint on their keys", () => {
    expect(properties["payload"]).toEqual({ type: "object", additionalProperties: {} });
  });

  it("carries only the bounds the tool declares", () => {
    expect(properties["top"]).toEqual({ type: "integer", minimum: 1, maximum: 50, description: "Page size" });
    expect(properties["skip"]).toEqual({ type: "integer", minimum: 0 });
    expect(properties["offset"]).toEqual({ type: "integer" });
    expect(properties["ratio"]).toEqual({ type: "number" });
  });

  it("keeps enums, descriptions and defaults", () => {
    expect(properties["action"]).toEqual({ type: "string", enum: ["list", "get"], description: "What to do" });
    expect(properties["options"]?.["properties"]).toEqual({ flag: { type: "boolean", default: false } });
  });
});

describe("a tool registered with the published schema", () => {
  async function connect(): Promise<{ client: Client; seen: unknown[]; close: () => Promise<void> }> {
    const seen: unknown[] = [];
    const server = new McpServer({ name: "schema-test", version: "1.0.0" });
    server.registerTool("probe", { description: "d", inputSchema: toolInputSchema(SHAPE) }, (args) => {
      seen.push(args);
      return { content: [{ type: "text", text: "ok" }] };
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "schema-test-client", version: "1.0.0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return { client, seen, close: () => client.close() };
  }

  it("lists exactly that schema", async () => {
    const { client, close } = await connect();
    try {
      const [tool] = (await client.listTools()).tools;
      expect(tool?.inputSchema).toEqual(publishedInputSchema(z.object(SHAPE)));
    } finally {
      await close();
    }
  });

  it("validates calls with Zod: defaults applied, unknown arguments dropped, wrong values refused", async () => {
    const { client, seen, close } = await connect();
    try {
      const ok = await client.callTool({ name: "probe", arguments: { action: "get", options: {}, extra: "x" } });
      expect(ok.isError).not.toBe(true);
      // An argument the schema does not know is dropped, not rejected, as before the SDK change.
      expect(seen).toEqual([{ action: "get", options: { flag: false } }]);

      const bad = await client.callTool({ name: "probe", arguments: { action: "remove", top: 500 } });
      expect(bad.isError).toBe(true);
      expect(seen).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

describe("lists and objects with very many entries", () => {
  const list = (entries: number, value: unknown) => Array.from({ length: entries }, () => value);
  const map = (entries: number, value: unknown) =>
    Object.fromEntries(list(entries, value).map((entry, i) => [`k${i}`, entry]));

  it("are refused before anybody looks at an entry", () => {
    let looks = 0;
    const entry = z.string().refine(() => ++looks > 0);
    const shape = z.object({ ids: listOf(entry).optional(), query: mapOf(entry).optional() });
    for (const [name, make] of Object.entries({ ids: list, query: map })) {
      looks = 0;
      const { error } = shape.safeParse({ [name]: make(MAX_ENTRIES + 1, "x") });
      expect([looks, error?.issues.map(({ path }) => path)], name).toEqual([0, [[name]]]);
      expect(error?.issues[0]?.message).toMatch(new RegExp(`^Too big: .*${MAX_ENTRIES}`));
      expect(shape.safeParse({ [name]: make(MAX_ENTRIES, "x") }).success, name).toBe(true);
      expect(looks, name).toBe(MAX_ENTRIES);
    }
  });

  /** Every part of a published schema, with the way to it. */
  function* partsOf(node: unknown, way = ""): Generator<[way: string, part: Record<string, unknown>]> {
    if (typeof node !== "object" || node === null) return;
    if (!Array.isArray(node)) yield [way, node as Record<string, unknown>];
    for (const [name, part] of Object.entries(node)) yield* partsOf(part, `${way}.${name}`);
  }

  it("have a limit in the arguments of every tool", async () => {
    const harness = await connectHarness();
    try {
      const { tools } = await harness.client.listTools();
      const found = tools.flatMap(({ name, inputSchema }) =>
        [...partsOf(inputSchema, name)].flatMap(([way, { type, additionalProperties: value, ...part }]) => {
          if (type === "array") return [[way, part["maxItems"]]];
          // Without a rule for its values there is nothing that could be wrong about them.
          const checked = type === "object" && typeof value === "object" && Object.keys(value ?? {}).length > 0;
          return checked ? [[way, part["maxProperties"]]] : [];
        }),
      );
      expect(found.length).toBeGreaterThan(9);
      expect(found.filter(([, limit]) => typeof limit !== "number")).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  it("don't make the answer long: it names the first problems and counts the others", async () => {
    const harness = await connectHarness();
    const wrong = { action: "update", formulaId: 7, steps: list(500, 0) };
    const calls = [
      { name: "sap_oc_manage_formula", arguments: wrong },
      { name: "sap_plan_change", arguments: { tool: "sap_oc_manage_formula", arguments: wrong } },
    ];
    try {
      for (const call of calls) {
        const { isError, content } = await harness.client.callTool(call);
        const [{ text } = { text: "" }] = content as Array<{ text: string }>;
        expect(isError).toBe(true);
        expect(text).toContain("steps.0: ");
        expect(text).toMatch(/ steps\.19: [^:]*: [^:]*, and 480 more$/);
      }
    } finally {
      await harness.close();
    }
  });
});
