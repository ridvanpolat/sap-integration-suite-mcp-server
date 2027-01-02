/**
 * src/core/access.ts
 *
 * Access classification of tool calls (docs/adr/0003-tool-access-classification.md):
 * every tool declares whether each of its actions reads, writes or destroys
 * state. The classification drives MCP tool annotations, the read-only
 * profile and per-call scope enforcement.
 */

import type { ToolAnnotations } from "@modelcontextprotocol/server";
import { unescaped } from "./http/address.js";

export type AccessLevel = "read" | "write" | "destructive";

/**
 * Marks calls that return business payloads (message bodies, stored entries, attachments):
 * `true` for every call of the tool, or the values of a dispatch argument that do.
 */
export type PayloadSpec = true | { readonly field: string; readonly values: readonly string[] };

/** What a deployment may do with the content of artifacts, such as scripts (docs/adr/0022 and 0023). */
export interface ContentAccess {
  /** MCP_ALLOW_CONTENT_READS */
  readonly reads: boolean;
}

interface AccessBase {
  /** Calls that return business payloads; they need payload access (MCP_ALLOW_PAYLOAD_ACCESS). */
  readonly payload?: PayloadSpec;
  /** The tool isn't offered to anybody before the operator allows this, not even with MCP_TOOL_VISIBILITY=all. */
  readonly content?: keyof ContentAccess;
}

export type AccessSpec = AccessBase &
  (
    | /** Every call has the same level. */ { readonly level: AccessLevel }
      /** The level depends on a dispatch argument such as `action`. Unknown values are destructive. */
    | { readonly field: string; readonly actions: Readonly<Record<string, AccessLevel>> }
    /** The level depends on several arguments; `levels` lists every possible outcome. */
    | {
        readonly classify: (args: Readonly<Record<string, unknown>>) => AccessLevel;
        readonly levels: readonly AccessLevel[];
      }
  );

/** Scope names required for each level; broader scopes imply narrower ones. */
export interface ScopeNames {
  readonly read: string;
  readonly write: string;
  readonly destructive: string;
}

export const DEFAULT_SCOPES: ScopeNames = { read: "sap.read", write: "sap.write", destructive: "sap.destructive" };

export function classifyAccess(spec: AccessSpec, args: Readonly<Record<string, unknown>>): AccessLevel {
  if ("level" in spec) return spec.level;
  if ("field" in spec) {
    const value = args[spec.field];
    return (typeof value === "string" && Object.hasOwn(spec.actions, value) && spec.actions[value]) || "destructive";
  }
  return spec.classify(args);
}

/** True when the call returns business payloads. */
export function returnsPayload(spec: AccessSpec, args: Readonly<Record<string, unknown>>): boolean {
  const payload = spec.payload;
  if (payload === undefined) return false;
  if (payload === true) return true;
  const value = args[payload.field];
  return typeof value === "string" && payload.values.includes(value);
}

const LEVEL_RANK: Readonly<Record<AccessLevel, number>> = { read: 0, write: 1, destructive: 2 };

/** True when `level` is within `max` (read ⊂ write ⊂ destructive). */
export function withinLevel(level: AccessLevel, max: AccessLevel): boolean {
  return LEVEL_RANK[level] <= LEVEL_RANK[max];
}

/**
 * The tools a deployment is for, by name, with the actions it may call or "all" of them
 * (MCP_ALLOWED_TOOLS, docs/adr/0013). An action is a value of the tool's `action` parameter.
 */
export type AllowedTools = ReadonlyMap<string, "all" | ReadonlySet<string>>;

/** True when the deployment has the tool with this action. Without a list it has all of them. */
export function isAllowed(tools: AllowedTools | undefined, name: string, action?: unknown): boolean {
  const actions = tools ? tools.get(name) : "all";
  return actions === "all" || (typeof action === "string" && actions?.has(action) === true);
}

/**
 * True when a link or an address leads to the exchange properties of a traced message. SAP counts them to its content
 * (https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/tracing-the-execution-of-an-integration-flow-4ec27d3.md),
 * and one can hold the whole body. OData has them as JSON, also in the answer to another address with `$expand`.
 */
export const namesExchangeProperties = (names: string): boolean => /exchangepropert/i.test(unescaped(names));

/**
 * True when `$expand` in a query leads to these properties, also from within the value of another option. Some servers start
 * an option at `;`, and behind one that decodes the query too early it starts at an escaped `&`.
 */
export const expandsToProperties = (query: string): boolean =>
  unescaped(query)
    .split(/[&;]/)
    .some((option) => {
      const [name = "", ...links] = option.split("=");
      return /expand/i.test(name) && namesExchangeProperties(links.join());
    });

/** What a caller may do: the highest access level, whether payloads may be returned, and with which tools. */
export interface AccessLimits {
  readonly maxLevel: AccessLevel;
  readonly payload: boolean;
  readonly tools?: AllowedTools | undefined;
  /** Without it the tools for content are left out. */
  readonly content?: ContentAccess | undefined;
}

export const UNLIMITED_ACCESS: AccessLimits = { maxLevel: "destructive", payload: true };

/** The part of an access specification that stays available within some limits. */
export interface RestrictedAccess {
  /** Specification for annotations: only the levels that remain possible. */
  readonly spec: AccessSpec;
  /** Dispatch values that are no longer offered, by argument name. */
  readonly removed: ReadonlyMap<string, ReadonlySet<string>>;
}

/**
 * Narrows an access specification to what `limits` allow, without the actions in `leftOut`. Returns
 * undefined when no call of the tool remains possible, so the tool is not offered at all.
 */
export function restrictAccess(
  spec: AccessSpec,
  limits: AccessLimits,
  leftOut: readonly string[] = [],
): RestrictedAccess | undefined {
  const removed = new Map<string, Set<string>>();
  const remove = (field: string, value: string) => {
    const values = removed.get(field) ?? new Set<string>();
    values.add(value);
    removed.set(field, values);
  };
  if (spec.content && !limits.content?.[spec.content]) return undefined;
  for (const action of leftOut) remove("action", action);
  if (spec.payload !== undefined && !limits.payload) {
    if (spec.payload === true) return undefined;
    for (const value of spec.payload.values) remove(spec.payload.field, value);
  }
  if ("level" in spec) {
    return withinLevel(spec.level, limits.maxLevel) ? { spec, removed } : undefined;
  }
  if ("field" in spec) {
    const kept: Record<string, AccessLevel> = {};
    for (const [action, level] of Object.entries(spec.actions)) {
      if (!withinLevel(level, limits.maxLevel)) remove(spec.field, action);
      else if (!removed.get(spec.field)?.has(action)) kept[action] = level;
    }
    if (Object.keys(kept).length === 0) return undefined;
    return { spec: { ...spec, actions: kept }, removed };
  }
  const levels = spec.levels.filter((level) => withinLevel(level, limits.maxLevel));
  return levels.length > 0 ? { spec: { ...spec, levels }, removed } : undefined;
}

function possibleLevels(spec: AccessSpec): ReadonlySet<AccessLevel> {
  if ("level" in spec) return new Set([spec.level]);
  if ("field" in spec) return new Set(Object.values(spec.actions));
  return new Set(spec.levels);
}

/** The argument that selects the access level; undefined when no single one does. */
export const dispatchField = (spec: AccessSpec): string | undefined => ("field" in spec ? spec.field : undefined);

/** The dispatch value reported in errors and audit records (e.g. the action name). */
export function describeAction(spec: AccessSpec, args: Readonly<Record<string, unknown>>): string | undefined {
  const field = dispatchField(spec);
  const value = field === undefined ? undefined : args[field];
  return typeof value === "string" ? value : undefined;
}

export interface AnnotationHints {
  /** All mutating actions can be repeated without additional effect. */
  readonly idempotent?: boolean;
  /** The tool can reach third parties beyond the configured SAP tenant. */
  readonly openWorld?: boolean;
}

/** MCP tool annotations derived from the access specification. */
export function deriveAnnotations(spec: AccessSpec, hints: AnnotationHints = {}): ToolAnnotations {
  const levels = possibleLevels(spec);
  const readOnly = levels.size > 0 && [...levels].every((l) => l === "read");
  const openWorldHint = hints.openWorld ?? false;
  if (readOnly) return { readOnlyHint: true, openWorldHint };
  return {
    readOnlyHint: false,
    destructiveHint: levels.has("destructive"),
    idempotentHint: hints.idempotent ?? false,
    openWorldHint,
  };
}

/** Expands granted scopes by the hierarchy destructive ⊇ write ⊇ read. */
export function expandScopes(granted: readonly string[], scopes: ScopeNames): string[] {
  const out = new Set(granted);
  if (out.has(scopes.destructive)) out.add(scopes.write);
  if (out.has(scopes.write)) out.add(scopes.read);
  return [...out];
}

/** The highest level the granted scopes allow; undefined when they include no scope of this server. */
export function grantedLevel(granted: readonly string[], scopes: ScopeNames): AccessLevel | undefined {
  const expanded = expandScopes(granted, scopes);
  if (expanded.includes(scopes.destructive)) return "destructive";
  if (expanded.includes(scopes.write)) return "write";
  return expanded.includes(scopes.read) ? "read" : undefined;
}

/** The scope needed for a level, and whether the granted scopes satisfy it. */
export function scopeSatisfied(level: AccessLevel, granted: readonly string[], scopes: ScopeNames): boolean {
  const expanded = expandScopes(granted, scopes);
  return expanded.includes(scopes[level]);
}
