/**
 * src/domains/IntegrationAssessment/shared.ts
 *
 * Paths, enums and helpers shared by the IntegrationAssessment tool groups.
 */

import { odataKeyFromInput } from "../../core/odata.js";

// ---------------------------------------------------------------------------
// Base Paths & Path Resolution
// ---------------------------------------------------------------------------

export const IA_PATHS = {
  ENTITIES: "/intas/entities/v1",
  MANAGEMENT: "/intas/management/v1",
} as const;

export function resolveIaPath(endpoint: string, defaultBase: string = IA_PATHS.ENTITIES): string {
  if (endpoint.startsWith("http://") || endpoint.startsWith("https://") || endpoint.startsWith("/intas/")) {
    return endpoint;
  }
  return `${defaultBase}/${endpoint.replace(/^\/+/, "")}`;
}

/** Plain ids and key predicates are parsed and re-serialized (see core/odata.ts). */
export function formatEntityKey(id: string): string {
  return odataKeyFromInput(id);
}

// ---------------------------------------------------------------------------
// Queryable Entities Enum (OData v2 / OpenAPI 3.0)
// ---------------------------------------------------------------------------

export const IaQueryableEntities = [
  "Application",
  "ApplicationInstance",
  "Vendor",
  "Technology",
  "TechnologyDomain",
  "TechnologyInstance",
  "TechnologyKeyCharacteristic",
  "TechnologyStyle",
  "Domain",
  "Style",
  "IntegrationPattern",
  "DeploymentModel",
  "DomainDetermination",
  "UseCasePattern",
  "KeyCharacteristicRecommendationDegree",
  "KeyCharacteristicGroup",
  "KeyCharacteristic",
  "KeyCharacteristicValue",
  "MessageFlow",
  "IntegrationFlow",
  "IntegrationFlowMessageFlow",
  "Request",
  "RequestLineItem",
  "RequestLineItemTechnologyInstanceDecision",
] as const;

export type IaQueryableEntity = (typeof IaQueryableEntities)[number];
