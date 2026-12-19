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
import { publishedInputSchema, toolInputSchema } from "../../src/core/schema.js";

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
