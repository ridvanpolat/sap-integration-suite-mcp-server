/**
 * src/core/permissions.ts
 *
 * What SAP asks for before it answers. Each domain lists the permissions its tools need, under the
 * name an operator has to enter, and a small read that shows whether the service key has one
 * (src/domains/<module>/permissions.ts). `--check` (src/check.ts) and the role table in
 * docs/operations.md are made from these lists; tests/conformance compares them with what the tools
 * send and with the roles SAP names for it.
 */

import type { EnvConfig } from "../config/env.js";
import type { AccessLimits } from "./access.js";
import type { QueryParams } from "./http/url.js";
import type { ToolDefinition } from "./tools.js";
import { restrictTool } from "./visibility.js";

export interface Probe {
  readonly path: string;
  readonly query?: QueryParams;
}

/** Tool name to the values of its dispatch arguments (`action`, `entity`, …), or "all" its calls. */
export type PermissionCalls = Readonly<Record<string, "all" | readonly string[]>>;

export interface SapPermission {
  readonly name: string;
  /** What it opens, in a few words. */
  readonly opens: string;
  readonly calls: PermissionCalls;
  /**
   * A small published read that SAP answers only with this permission. Without one nothing shows it
   * except a change or a stored message, and the check says so.
   */
  readonly probe?: Probe | ((config: EnvConfig) => Probe);
  /** SAP doesn't offer it on every tenant, so "not found" is no sign of a wrong address. */
  readonly onSomeTenants?: true;
  /** The tools work without it and say what they lack. */
  readonly optional?: true;
}

/** The calls of a permission that a deployment offers within `limits`; undefined when it offers none. */
export function offeredCalls(
  calls: PermissionCalls,
  tools: readonly ToolDefinition[],
  limits: AccessLimits,
): PermissionCalls | undefined {
  const offered: Record<string, "all" | readonly string[]> = {};
  for (const [name, values] of Object.entries(calls)) {
    const tool = tools.find((t) => t.name === name);
    const view = tool && restrictTool(tool, limits);
    if (!view) continue;
    const removed = new Set([...view.removed.values()].flatMap((set) => [...set]));
    const left = values === "all" ? values : values.filter((value) => !removed.has(value));
    if (left.length > 0) offered[name] = left;
  }
  return Object.keys(offered).length > 0 ? offered : undefined;
}
