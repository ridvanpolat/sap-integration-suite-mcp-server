/**
 * src/core/access.ts
 *
 * Access classification of tool calls (docs/adr/0003-tool-access-classification.md):
 * every tool declares whether each of its actions reads, writes or destroys
 * state. The classification drives MCP tool annotations, the read-only
 * profile and per-call scope enforcement.
 */

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

export type AccessLevel = "read" | "write" | "destructive";

export type AccessSpec =
  /** Every call has the same level. */
  | { readonly level: AccessLevel }
  /** The level depends on a dispatch argument such as `action`. Unknown values are destructive. */
  | { readonly field: string; readonly actions: Readonly<Record<string, AccessLevel>> }
  /** The level depends on several arguments; `levels` lists every possible outcome. */
  | {
      readonly classify: (args: Readonly<Record<string, unknown>>) => AccessLevel;
      readonly levels: readonly AccessLevel[];
    };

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
    return (typeof value === "string" ? spec.actions[value] : undefined) ?? "destructive";
  }
  return spec.classify(args);
}

function possibleLevels(spec: AccessSpec): ReadonlySet<AccessLevel> {
  if ("level" in spec) return new Set([spec.level]);
  if ("field" in spec) return new Set(Object.values(spec.actions));
  return new Set(spec.levels);
}

/** The dispatch value reported in errors and audit records (e.g. the action name). */
export function describeAction(spec: AccessSpec, args: Readonly<Record<string, unknown>>): string | undefined {
  if ("field" in spec) {
    const value = args[spec.field];
    return typeof value === "string" ? value : undefined;
  }
  return undefined;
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

/** The scope needed for a level, and whether the granted scopes satisfy it. */
export function scopeSatisfied(level: AccessLevel, granted: readonly string[], scopes: ScopeNames): boolean {
  const expanded = expandScopes(granted, scopes);
  return expanded.includes(scopes[level]);
}
