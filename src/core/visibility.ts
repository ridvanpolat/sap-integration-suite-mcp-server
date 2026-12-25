/**
 * src/core/visibility.ts
 *
 * The tool list a caller sees (docs/adr/0013-tool-visibility-and-payload-access.md): a tool is
 * offered only with the actions the caller may use. Actions above the caller's access level, payload
 * actions while payload access is off, and actions outside MCP_ALLOWED_TOOLS are removed from the
 * published input schema; a tool with nothing left is not registered. The per-call checks in the
 * tool pipeline stay in place.
 */

import { z } from "zod";
import { isAllowed, restrictAccess, type AccessLimits, type AccessSpec } from "./access.js";

type ZodTypeAny = z.ZodType;
/** Input fields of a tool: argument name to schema. */
export type ToolShape = Readonly<Record<string, z.ZodType>>;

/** A tool as offered within some limits: narrowed input schema and the access left for annotations. */
export interface ToolView {
  readonly inputSchema: ToolShape;
  readonly access: AccessSpec;
  /** Dispatch values that are not offered, by argument name. */
  readonly removed: ReadonlyMap<string, ReadonlySet<string>>;
}

/** True when the view offers a call with these arguments (no argument selects a removed value). */
export function offersCall(view: ToolView, args: Readonly<Record<string, unknown>>): boolean {
  for (const [field, removed] of view.removed) {
    const value = args[field];
    if (typeof value === "string" && removed.has(value)) return false;
  }
  return true;
}

/** Sentence appended to the description of a tool that is offered without some of its actions. */
export function removedNote(view: ToolView): string {
  const values = [...view.removed.values()].flatMap((set) => [...set]);
  return values.length > 0 ? ` Not available to this caller: ${values.join(", ")}.` : "";
}

/** The values of a tool's `action` parameter; empty for a tool without one. */
export function actionsOf(definition: { readonly inputSchema: ToolShape }): readonly string[] {
  const action = definition.inputSchema["action"];
  return action instanceof z.ZodEnum ? (action.options as readonly string[]) : [];
}

/** Number of values left, or undefined when the schema is not an enum this module can narrow. */
function narrowEnum(
  schema: ZodTypeAny,
  removed: ReadonlySet<string>,
): { schema: ZodTypeAny; left: number } | undefined {
  const describe = (next: ZodTypeAny) => (schema.description ? next.describe(schema.description) : next);
  if (schema instanceof z.ZodEnum) {
    const options = schema.options as readonly string[];
    const values = options.filter((value) => !removed.has(value));
    if (values.length === options.length) return { schema, left: values.length };
    if (values.length === 0) return { schema, left: 0 };
    return { schema: describe(z.enum(values as [string, ...string[]])), left: values.length };
  }
  if (schema instanceof z.ZodOptional) {
    const inner = narrowEnum(schema.unwrap() as ZodTypeAny, removed);
    return inner && { schema: describe(inner.schema.optional()), left: inner.left };
  }
  if (schema instanceof z.ZodDefault) {
    const inner = narrowEnum(schema.removeDefault() as ZodTypeAny, removed);
    if (!inner) return undefined;
    const fallback: unknown = schema.def.defaultValue;
    // A default that is no longer offered is dropped: the caller has to choose an action.
    const kept = typeof fallback === "string" && removed.has(fallback) ? inner.schema : inner.schema.default(fallback);
    return { schema: describe(kept), left: inner.left };
  }
  return undefined;
}

/**
 * The view of a tool within `limits`, or undefined when the tool is not offered: no access level
 * is left, or a dispatch argument has no value left.
 */
export function restrictTool(
  definition: { readonly name: string; readonly inputSchema: ToolShape; readonly access: AccessSpec },
  limits: AccessLimits,
): ToolView | undefined {
  const { name, access } = definition;
  if (limits.tools && !limits.tools.has(name)) return undefined;
  const leftOut = actionsOf(definition).filter((action) => !isAllowed(limits.tools, name, action));
  const restricted = restrictAccess(access, limits, leftOut);
  if (!restricted) return undefined;
  if (restricted.removed.size === 0) {
    return { inputSchema: definition.inputSchema, access: restricted.spec, removed: restricted.removed };
  }
  const inputSchema: Record<string, ZodTypeAny> = { ...definition.inputSchema };
  for (const [field, removed] of restricted.removed) {
    const current = inputSchema[field];
    const narrowed = current && narrowEnum(current, removed);
    if (!narrowed) continue;
    if (narrowed.left === 0) return undefined;
    inputSchema[field] = narrowed.schema;
  }
  return { inputSchema, access: restricted.spec, removed: restricted.removed };
}
