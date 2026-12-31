/**
 * src/domains/IntegrationAssessment/shared.ts
 *
 * Paths, enums and helpers shared by the IntegrationAssessment tool groups.
 */

import { unchecked } from "../../core/change-plan/state.js";
import { ODataInputError, odataKeyFromInput } from "../../core/odata.js";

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

/** For the plan of a call that creates one (docs/adr/0021). */
export const NEW_ENTITY = unchecked("SAP gives a new entity its ID, so nothing can be read before it is there");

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

/**
 * Navigation properties SAP publishes for a single entity (specs/IntegrationAssessment/EntitiesAPI.yaml,
 * docs/adr/0015), all one level deep. Entities without one are left out.
 */
export const IA_NAVIGATION: Readonly<Partial<Record<IaQueryableEntity, readonly string[]>>> = {
  Application: ["ApplicationInstances", "Vendor"],
  ApplicationInstance: ["Application", "DeploymentModel"],
  Technology: [
    "Vendor",
    "TechnologyDomains",
    "TechnologyInstances",
    "TechnologyStyles",
    "TechnologyKeyCharacteristics",
  ],
  TechnologyDomain: ["Technology", "Domain"],
  TechnologyInstance: ["Technology", "DeploymentModel"],
  TechnologyKeyCharacteristic: ["Technology", "KeyCharacteristicValue", "RecommendationDegree"],
  TechnologyStyle: ["Technology", "Style"],
  IntegrationPattern: ["Domain", "Style"],
  DomainDetermination: ["Domain", "SourceDeploymentModel", "TargetDeploymentModel"],
  UseCasePattern: ["Style"],
  KeyCharacteristic: ["KeyCharacteristicGroup"],
  KeyCharacteristicValue: ["KeyCharacteristic"],
  MessageFlow: ["SourceApplicationInstance", "TargetApplicationInstance", "Domain", "Style"],
  IntegrationFlow: ["IntegrationFlowMessageFlows"],
  IntegrationFlowMessageFlow: ["IntegrationFlow", "MessageFlow"],
  Request: ["RequestLineItems"],
  RequestLineItem: ["Request", "IntegrationFlow", "RequestLineItemTechnologyInstanceDecisions"],
  RequestLineItemTechnologyInstanceDecision: ["RequestLineItem", "TechnologyInstance"],
};

/** Path segment of a published navigation property; anything else is refused before a request. */
export function navigationSegment(entity: IaQueryableEntity, property: string): string {
  const offered = IA_NAVIGATION[entity] ?? [];
  const name = offered.find((candidate) => candidate === property.replace(/^\/+/, ""));
  if (name) return `/${name}`;
  throw new ODataInputError(
    `${entity} has no navigation property ${JSON.stringify(property)}. ` +
      (offered.length > 0 ? `SAP publishes: ${offered.join(", ")}` : "SAP publishes none for it"),
  );
}
