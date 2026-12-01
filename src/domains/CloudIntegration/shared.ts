/**
 * src/domains/CloudIntegration/shared.ts
 *
 * Paths, enums and helpers shared by the CloudIntegration tool groups.
 */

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
