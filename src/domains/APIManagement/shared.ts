/**
 * src/domains/APIManagement/shared.ts
 *
 * Paths, enums and helpers shared by the APIManagement tool groups.
 */

import type { McpToolResult } from "../../core/errors.js";
import type { ToolContext } from "../../core/tools.js";

// ---------------------------------------------------------------------------
// Base Paths & Path Resolution
// ---------------------------------------------------------------------------

export const APIM_PATHS = {
  MGMT: "/apiportal/api/1.0/Management.svc",
  ANALYTICS: "/api/1.0/AnalyticsService",
} as const;

export function resolvePath(endpoint: string, basePath: string = APIM_PATHS.MGMT): string {
  if (
    endpoint.startsWith("http://") ||
    endpoint.startsWith("https://") ||
    endpoint.startsWith("/apiportal/") ||
    endpoint.startsWith("/sapapimanagement/") ||
    endpoint.startsWith("/odata/")
  ) {
    return endpoint;
  }
  return `${basePath}/${endpoint.replace(/^\/+/, "")}`;
}

/**
 * The entities linked to one entity, e.g. the policies of a proxy. SAP publishes no request for the
 * list itself, but offers `$expand` on the entity (docs/adr/0015).
 */
export async function listLinked(ctx: ToolContext, entity: string, property: string): Promise<McpToolResult> {
  const res = await ctx.client.get<Record<string, unknown> | null>(resolvePath(entity), { $expand: property });
  const linked = res.data?.[property];
  const items = Array.isArray(linked) ? linked : (linked as { results?: unknown } | null | undefined)?.results;
  if (!Array.isArray(items)) {
    const message = `SAP's answer for ${entity} holds no ${property}, although requested`;
    return ctx.fail("UPSTREAM_INVALID_RESPONSE", message, { quoted: true });
  }
  const limit = ctx.config?.maxResults ?? 50;
  return ctx.ok(items.slice(0, limit), items.length > limit);
}

// ---------------------------------------------------------------------------
// Queryable Entities Enum
// ---------------------------------------------------------------------------

export const ApimQueryableEntities = [
  "APIProxies",
  "APIProducts",
  "APIProviders",
  "Applications",
  "Developers",
  "KeyMapEntries",
  "CertificateStores",
  "VirtualHosts",
  "Subscriptions",
  "RatePlans",
] as const;

export type ApimQueryableEntity = (typeof ApimQueryableEntities)[number];
