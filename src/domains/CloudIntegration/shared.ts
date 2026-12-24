/**
 * src/domains/CloudIntegration/shared.ts
 *
 * Paths, enums and helpers shared by the CloudIntegration tool groups.
 */

import type { ToolContext } from "../../core/tools.js";

/** Entries a list returns at most (SAP_MAX_RESULTS), for lists the server filters itself. */
export const resultLimit = (ctx: ToolContext): number => ctx.config?.maxResults ?? 50;

/**
 * Where the tenant runs, as far as its host name shows it. SAP offers some requests on one platform
 * only. A gateway or a custom host hides the platform.
 */
export function platformOf(url: string | undefined): "cloud-foundry" | "neo" | "unknown" {
  const host = url ? new URL(url).hostname : "";
  if (/\.cfapps\./.test(host)) return "cloud-foundry";
  // <tenant>-tmn.hci.<region>.hana.ondemand.com
  return /-tmn\.hci\./.test(host) ? "neo" : "unknown";
}

// ---------------------------------------------------------------------------
// Queryable Entities Enum (OData v2)
// ---------------------------------------------------------------------------

export const CpiQueryableEntities = [
  "IntegrationPackages",
  "IntegrationDesigntimeArtifacts",
  "IntegrationRuntimeArtifacts",
  "MessageProcessingLogs",
  "DataStores",
  "DataStoreEntries",
  "Variables",
  "KeystoreEntries",
  "UserCredentials",
  "CertificateUserMappings",
  "Partners",
  "AuthorizedUsers",
  "AlternativePartners",
] as const;

export type CpiQueryableEntity = (typeof CpiQueryableEntities)[number];

/**
 * Key properties of each entity, as SAP's definitions in specs/ name them (docs/adr/0015).
 * SAP offers no request for a single partner, so `Partners` has none.
 */
export const CPI_ENTITY_KEYS: Readonly<Record<CpiQueryableEntity, readonly string[]>> = {
  IntegrationPackages: ["Id"],
  IntegrationDesigntimeArtifacts: ["Id", "Version"],
  IntegrationRuntimeArtifacts: ["Id"],
  MessageProcessingLogs: ["MessageGuid"],
  DataStores: ["DataStoreName", "IntegrationFlow", "Type"],
  DataStoreEntries: ["Id", "DataStoreName", "IntegrationFlow", "Type"],
  Variables: ["VariableName", "IntegrationFlow"],
  KeystoreEntries: ["Hexalias"],
  UserCredentials: ["Name"],
  CertificateUserMappings: ["Id"],
  Partners: [],
  AuthorizedUsers: ["User"],
  AlternativePartners: ["Hexagency", "Hexscheme", "Hexid"],
};

/** SAP requires the name of the keystore on every read of its entries; `system` is the tenant's own. */
export const TENANT_KEYSTORE = { keystoreName: "system" } as const;

/**
 * Entities for which SAP supports no query options
 * (https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md).
 */
export const WITHOUT_QUERY_OPTIONS: ReadonlySet<CpiQueryableEntity> = new Set([
  "DataStores",
  "DataStoreEntries",
  "Variables",
]);
