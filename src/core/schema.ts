/**
 * src/core/schema.ts
 *
 * The schemas a tool publishes in `tools/list`. Tool arguments are declared with Zod; the
 * published JSON Schema is part of the public contract (docs/adr/0012), so it is generated here
 * instead of by the SDK's default conversion, which would change it:
 *   - objects of an input are closed (`additionalProperties: false`), as they have been published
 *     since 1.x; unknown arguments are still dropped rather than rejected when a call is validated.
 *     Objects of a result are open, because fields can be added to it;
 *   - integers carry only the bounds the tool declares, not the safe-integer range Zod adds;
 *   - free-form objects carry no `propertyNames` constraint.
 * The dialect is the one the SDK asks for (JSON Schema 2020-12).
 */

import { z } from "zod";
import type { StandardSchemaV1, StandardSchemaWithJSON } from "@modelcontextprotocol/server";

export type JsonSchema = Record<string, unknown>;
type Target = NonNullable<NonNullable<Parameters<typeof z.toJSONSchema>[1]>["target"]>;

/** More entries than any call means. Every one is checked, so a list and an object with checked values have a limit. */
export const MAX_ENTRIES = 10_000;

/** A list as an argument. */
export const listOf = <T extends z.ZodType>(entry: T) => z.array(entry).max(MAX_ENTRIES);

/** An object with any names as an argument, whose values are checked. Zod has no limit for its size. */
export const mapOf = <T extends z.ZodType>(value: T) =>
  z.preprocess(
    (input, ctx) => {
      if (typeof input !== "object" || input === null || Object.keys(input).length <= MAX_ENTRIES) return input;
      ctx.addIssue({ code: "custom", message: `Too big: expected object to have <=${MAX_ENTRIES} entries` });
      return z.NEVER;
    },
    z.record(z.string(), value).meta({ maxProperties: MAX_ENTRIES }),
  );

/** Whether an object has more values than `max`, at any depth. Stops counting then. */
export function hasMoreValues(whole: object, max: number): boolean {
  const open: unknown[] = Object.values(whole);
  for (let seen = 0; open.length > 0; seen++) {
    if (seen + open.length > max) return true;
    const value = open.pop();
    if (typeof value !== "object" || value === null) continue;
    for (const part of Object.values(value)) open.push(part);
  }
  return false;
}

const isPlainStringSchema = (value: unknown): boolean =>
  typeof value === "object" && value !== null && JSON.stringify(value) === '{"type":"string"}';

/** JSON Schema of a tool's arguments or its result, as published. */
export function publishedSchema(
  schema: z.ZodObject,
  { target, io }: { readonly target: Target; readonly io: "input" | "output" },
): JsonSchema {
  return z.toJSONSchema(schema, {
    target,
    io,
    override: ({ zodSchema, jsonSchema }) => {
      const node = jsonSchema as JsonSchema;
      const type = zodSchema._zod.def.type;
      if (type === "object") {
        if (io === "output") delete node["additionalProperties"];
        else node["additionalProperties"] ??= false;
      }
      if (type === "record" && isPlainStringSchema(node["propertyNames"])) delete node["propertyNames"];
      if (node["maximum"] === Number.MAX_SAFE_INTEGER) delete node["maximum"];
      if (node["minimum"] === Number.MIN_SAFE_INTEGER) delete node["minimum"];
    },
  });
}

/** JSON Schema of a tool's arguments, as published. */
export function publishedInputSchema(schema: z.ZodObject, target: Target = "draft-2020-12"): JsonSchema {
  return publishedSchema(schema, { target, io: "input" });
}

/** Nobody reads more problems than this at once, and a model pays for each. */
const NAMED_PROBLEMS = 20;

/** What is wrong about arguments: the first problems, and how many more there are. */
export function describeProblems(issues: readonly StandardSchemaV1.Issue[]): string {
  const problems = issues.slice(0, NAMED_PROBLEMS).map(({ path = [], message }) => {
    const at = path.map((key) => String(typeof key === "object" ? key.key : key)).join(".");
    return at ? `${at}: ${message}` : message;
  });
  if (issues.length > NAMED_PROBLEMS) problems.push(`and ${issues.length - NAMED_PROBLEMS} more`);
  return problems.join(", ");
}

/** Arguments that don't fit a tool's input schema, with what is wrong about them. */
export class InvalidArguments {
  constructor(
    readonly problems: string,
    /** As the caller sent them. */
    readonly sent: unknown,
  ) {}
}

/** What the caller sent, by the arguments that a tool gets: those have defaults and lack unknown members. */
const SENT = new WeakMap<object, unknown>();

/** The arguments of a call as the caller sent them. */
export const sentArguments = (args: object): unknown => SENT.get(args) ?? args;

/**
 * The SDK answers invalid arguments with a text and nothing else. With this schema they reach the tool
 * pipeline as `InvalidArguments` instead, which gives their error the form of every other one.
 */
export function reportInvalid(schema: StandardSchemaWithJSON): StandardSchemaWithJSON {
  const standard = schema["~standard"];
  return {
    "~standard": {
      ...standard,
      validate: async (value) => {
        const result = await standard.validate(value);
        if (result.issues) return { value: new InvalidArguments(describeProblems(result.issues), value) };
        SENT.set(result.value as object, value);
        return result;
      },
    },
  };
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
