/**
 * src/domains/APIManagement/shared.ts
 *
 * Paths, enums and helpers shared by the APIManagement tool groups.
 */

// ---------------------------------------------------------------------------
// Base Paths & Path Resolution
// ---------------------------------------------------------------------------

export const APIM_PATHS = {
  MGMT: "/apiportal/api/1.0/Management.svc",
  DEV_PORTAL: "/odata/1.0/data.svc",
  ANALYTICS: "/apiportal/analytics/api/1.0/AnalyticsService",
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
