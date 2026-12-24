/**
 * src/domains/OpenConnectors/index.ts
 *
 * Open Connectors (OC) Domain Module for SAP Integration Suite MCP Server.
 *
 * Implements semantic MCP tools, resources, and prompts for:
 *   - Connectors Catalog (Elements discovery, authentication, objects, swagger docs)
 *   - Connector Instances (Lifecycle, configuration, health validation, event polling)
 *   - Common Resources / VDRs (Virtual Data Resources, canonical models, transformations)
 *   - Formulas & Workflows (Orchestration templates, triggers, steps, instance execution)
 *   - Hubs (Functional categories: CRM, Finance, Helpdesk, Documents, etc.)
 *   - Background Jobs & Event Polling (Scheduled tasks, suspended polling detection)
 *   - Usage, Analytics & Audit Logs (Traffic metrics, latency percentiles, audit trails)
 *
 * Requests follow SAP's API definitions in specs/OpenConnectors.
 */

import { defineDomain } from "../../core/domain.js";
import { connectorsTools } from "./tools/connectors.js";
import { vdrsTools } from "./tools/vdrs.js";
import { formulasTools } from "./tools/formulas.js";
import { operationsTools } from "./tools/operations.js";
import { permissions } from "./permissions.js";
import { resources } from "./resources.js";
import { prompts } from "./prompts.js";

export * from "./shared.js";

const OpenConnectorsDomain = defineDomain({
  domainKey: "open-connectors",
  tools: [...connectorsTools, ...vdrsTools, ...formulasTools, ...operationsTools],
  permissions,
  resources,
  prompts,
});

export default OpenConnectorsDomain;
