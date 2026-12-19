/**
 * src/core/schema.ts
 *
 * The input schema a tool publishes in `tools/list`. Tool arguments are declared with Zod; the
 * published JSON Schema is part of the public contract (docs/adr/0012), so it is generated here
 * instead of by the SDK's default conversion, which would change it:
 *   - objects are closed (`additionalProperties: false`), as they have been published since 1.x;
 *     unknown arguments are still dropped rather than rejected when a call is validated;
 *   - integers carry only the bounds the tool declares, not the safe-integer range Zod adds;
 *   - free-form objects carry no `propertyNames` constraint.
 * The dialect is the one the SDK asks for (JSON Schema 2020-12).
 */

import { z } from "zod";
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";

type JsonSchema = Record<string, unknown>;
type Target = NonNullable<NonNullable<Parameters<typeof z.toJSONSchema>[1]>["target"]>;

const isPlainStringSchema = (value: unknown): boolean =>
  typeof value === "object" && value !== null && JSON.stringify(value) === '{"type":"string"}';

/** JSON Schema of a tool's arguments, as published. */
export function publishedInputSchema(schema: z.ZodObject, target: Target = "draft-2020-12"): JsonSchema {
  return z.toJSONSchema(schema, {
    target,
    io: "input",
    override: ({ zodSchema, jsonSchema }) => {
      const node = jsonSchema as JsonSchema;
      const type = zodSchema._zod.def.type;
      if (type === "object" && node["additionalProperties"] === undefined) node["additionalProperties"] = false;
      if (type === "record" && isPlainStringSchema(node["propertyNames"])) delete node["propertyNames"];
      if (node["maximum"] === Number.MAX_SAFE_INTEGER) delete node["maximum"];
      if (node["minimum"] === Number.MIN_SAFE_INTEGER) delete node["minimum"];
    },
  });
}

/**
 * Wraps a tool's argument shape for registration: calls are validated by Zod, `tools/list`
 * publishes `publishedInputSchema`.
 */
export function toolInputSchema<S extends Readonly<Record<string, z.ZodType>>>(
  shape: S,
): StandardSchemaWithJSON<z.input<z.ZodObject<S>>, z.output<z.ZodObject<S>>> {
  const schema = z.object(shape);
  const standard = schema["~standard"];
  const cache = new Map<string, JsonSchema>();
  const published = (options: { readonly target: string }): JsonSchema => {
    let json = cache.get(options.target);
    if (!json) {
      json = publishedInputSchema(schema, options.target);
      cache.set(options.target, json);
    }
    return json;
  };
  return {
    "~standard": {
      version: standard.version,
      vendor: standard.vendor,
      validate: (value) => standard.validate(value),
      jsonSchema: { input: published, output: published },
    },
  };
}
