/**
 * tests/support/structured-results.ts
 *
 * Checks of `structuredContent` (ADR 0016): against the published schemas, read strictly, and for text
 * that stands outside `untrusted`.
 */

import { readFileSync } from "node:fs";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/server/validators/ajv";

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Schema = Record<string, unknown>;

export const ENVELOPE = JSON.parse(
  readFileSync(new URL("../../schemas/tool-result/v1.json", import.meta.url), "utf8"),
) as Schema;

const validator = new AjvJsonSchemaValidator();

/**
 * Copy of a schema that allows no undeclared field. The published schemas allow them, because a
 * release can add some; here an undeclared field is one that somebody forgot to declare.
 */
export function closed(schema: Schema): Schema {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== "object" || node === null) return node;
    const copy = Object.fromEntries(Object.entries(node).map(([key, value]) => [key, walk(value)]));
    return copy["type"] === "object" && copy["properties"] ? { ...copy, unevaluatedProperties: false } : copy;
  };
  return walk(schema) as Schema;
}

/** The problems of a value, or undefined when it fits. */
export function problemsOf(schema: Schema, value: unknown): string | undefined {
  // As it arrives at a client: without fields that hold `undefined`.
  const result = validator.getValidator(schema)(JSON.parse(JSON.stringify(value)));
  return result.valid ? undefined : result.errorMessage;
}

/** The envelope, strict about its own fields. What tools put into them is in their own schemas. */
const { found, basis, ...parts } = ENVELOPE["$defs"] as Record<string, Schema>;
export const STRICT_ENVELOPE: Schema = {
  ...ENVELOPE,
  $id: "strict",
  unevaluatedProperties: false,
  $defs: { found, basis, ...Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, closed(part)])) },
};

/** What a result says outside its `untrusted` objects. */
export function trustedPart(value: unknown): Json {
  return JSON.parse(JSON.stringify(value), (key, entry: unknown) => (key === "untrusted" ? undefined : entry)) as Json;
}
