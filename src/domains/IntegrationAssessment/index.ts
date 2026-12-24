/**
 * src/domains/IntegrationAssessment/index.ts
 *
 * Integration Assessment (IA) Domain Module for SAP Integration Suite MCP Server.
 *
 * Implements semantic MCP tools, resources, and prompts for:
 *   - ISA-M Architecture Entities (Applications, Instances, Vendors, Technologies, Domains, Styles, Patterns)
 *   - Key Characteristics & Evaluation Criteria (Groups, Characteristics, Values, Recommendation Degrees)
 *   - Architecture Landscape & Flows (MessageFlows, IntegrationFlows)
 *   - Integration Assessment Requests & Decisions (Requests, Line Items, Decisions, CreateInterfaceRequest)
 *   - Tenant Content Management (ExportContent, ImportContent)
 *
 * Requests follow SAP's API definitions in specs/IntegrationAssessment.
 */

import { defineDomain } from "../../core/domain.js";
import { catalogTools } from "./tools/catalog.js";
import { landscapeTools } from "./tools/landscape.js";
import { assessmentTools } from "./tools/assessment.js";
import { permissions } from "./permissions.js";
import { resources } from "./resources.js";
import { prompts } from "./prompts.js";

export * from "./shared.js";

const IntegrationAssessmentDomain = defineDomain({
  domainKey: "integration-assessment",
  tools: [...catalogTools, ...landscapeTools, ...assessmentTools],
  permissions,
  resources,
  prompts,
});

export default IntegrationAssessmentDomain;
