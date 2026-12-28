/**
 * src/domains/CloudIntegration/index.ts
 *
 * Cloud Integration (CPI) Domain Module for SAP Integration Suite MCP Server.
 *
 * Implements semantic MCP tools, resources, and prompts for:
 *   - Integration Packages (Design time catalog, creation, updates)
 *   - Integration Designtime Artifacts (iFlows, value mappings, script collections)
 *   - Runtime Artifacts (Worker node deployments, status, errors, undeploy)
 *   - Message Processing Logs (MPL monitoring, error details, run steps, attachments)
 *   - Data Stores & Variables (Payload persistence, message store inspection)
 *   - JMS queues (broker, queues, messages; move, retry, delete)
 *   - Security Content (Keystores, certificates, credentials, certificate mappings)
 *   - Partner Directory (B2B Partners, authorized users, parameters, alternative partners)
 *   - Diagnostics (message search by business key, failure summary, flow health,
 *     expiring security material, inbound access log, recent changes, what a flow is made of)
 *   - The list of all messages that ended, for a program that keeps them (off by default)
 *   - Checks (whether SAP can build an integration flow, SAP's design guidelines)
 *   - Content (files of an artifact, differences between two versions, changes of one)
 *
 */

import { defineDomain } from "../../core/domain.js";
import { catalogTools } from "./tools/catalog.js";
import { designTools } from "./tools/design.js";
import { runtimeTools } from "./tools/runtime.js";
import { storesTools } from "./tools/stores.js";
import { queueTools } from "./tools/queues.js";
import { messageDiagnosticsTools } from "./tools/diagnostics.js";
import { endedMessagesTools } from "./tools/ended-messages.js";
import { processHealthTools } from "./tools/process-health.js";
import { tenantDiagnosticsTools } from "./tools/diagnostics-tenant.js";
import { changeTools } from "./tools/changes.js";
import { flowDescriptionTools } from "./tools/flow-description.js";
import { artifactCheckTools } from "./tools/artifact-checks.js";
import { contentReadingTools } from "./tools/content-reading.js";
import { contentChangingTools } from "./tools/content-changing.js";
import { permissions } from "./permissions.js";
import { resources } from "./resources.js";
import { prompts } from "./prompts.js";

export * from "./shared.js";

const CloudIntegrationDomain = defineDomain({
  domainKey: "cloud-integration",
  tools: [
    ...catalogTools,
    ...designTools,
    ...runtimeTools,
    ...storesTools,
    ...queueTools,
    ...messageDiagnosticsTools,
    ...processHealthTools,
    ...tenantDiagnosticsTools,
    ...changeTools,
    ...flowDescriptionTools,
    ...endedMessagesTools,
    ...artifactCheckTools,
    ...contentReadingTools,
    ...contentChangingTools,
  ],
  permissions,
  resources,
  prompts,
});

export default CloudIntegrationDomain;
