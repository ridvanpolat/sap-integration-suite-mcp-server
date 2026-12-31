/**
 * tests/support/tools.ts
 *
 * The definitions of every tool, as the domains declare them.
 */

import type { AccessLevel, AccessSpec } from "../../src/core/access.js";
import { DOMAIN_MANIFEST } from "../../src/core/domains.js";
import { loadDomainModule } from "../../src/core/registry.js";
import type { ToolDefinition } from "../../src/core/tools.js";

/** Every tool of every domain. The export tool belongs to none of them. */
export async function allTools(): Promise<ToolDefinition[]> {
  const domains = await Promise.all(DOMAIN_MANIFEST.map((entry) => loadDomainModule(entry)));
  return domains.flatMap(({ tools }) => [...tools]);
}

/** Every access level that a call of the tool can have. */
export function levelsOf(access: AccessSpec): readonly AccessLevel[] {
  if ("level" in access) return [access.level];
  return "actions" in access ? Object.values(access.actions) : access.levels;
}
