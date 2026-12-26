/**
 * src/core/allowed-tools.ts
 *
 * Compares the names in MCP_ALLOWED_TOOLS (docs/adr/0013) with the tools of this server, so that a
 * typing error stops the start instead of quietly leaving a tool out.
 */

import { getActiveDomains, type EnvConfig } from "../config/env.js";
import type { AllowedTools } from "./access.js";
import { PLAN_TOOL_NAME } from "./change-plan/state.js";
import { DOMAIN_MANIFEST } from "./domains.js";
import { EXPORT_TOOL_NAME } from "./export.js";
import { loadDomainModule } from "./registry.js";
import { actionsOf } from "./visibility.js";

/**
 * What the list names and this server doesn't have, one sentence each. The modules of services that
 * aren't configured are loaded only for names that the configured ones don't have.
 */
export async function findUnknownTools(tools: AllowedTools, config: EnvConfig): Promise<string[]> {
  const active = new Set(getActiveDomains(config));
  const entries = [...DOMAIN_MANIFEST].sort((a, b) => Number(active.has(b.key)) - Number(active.has(a.key)));
  const actions = new Map<string, readonly string[]>([
    [EXPORT_TOOL_NAME, []],
    [PLAN_TOOL_NAME, []],
  ]);
  for (const entry of entries) {
    if ([...tools.keys()].every((name) => actions.has(name))) break;
    for (const tool of (await loadDomainModule(entry)).tools) actions.set(tool.name, actionsOf(tool));
  }
  return [...tools].flatMap(([name, named]) => {
    const known = actions.get(name);
    if (!known) return [`"${name}" is not a tool`];
    if (named === "all") return [];
    if (known.length === 0) return [`"${name}" has no actions, so it stands on its own`];
    const unknown = [...named].filter((action) => !known.includes(action));
    return unknown.map((action) => `"${name}" has no action "${action}"; it has ${known.join(", ")}`);
  });
}

/** Lists that were found to be right: one server is built per session or request, the list is one. */
const CHECKED = new WeakSet<AllowedTools>();

/** Throws when MCP_ALLOWED_TOOLS names a tool or an action that this server doesn't have. */
export async function assertToolsExist(config: EnvConfig): Promise<void> {
  const tools = config.allowedTools;
  if (!tools || CHECKED.has(tools)) return;
  const unknown = await findUnknownTools(tools, config);
  if (unknown.length > 0) {
    const lines = unknown.map((sentence) => `\n  • ${sentence}`);
    throw new Error(`MCP_ALLOWED_TOOLS names what this server doesn't have:${lines.join("")}`);
  }
  CHECKED.add(tools);
}
