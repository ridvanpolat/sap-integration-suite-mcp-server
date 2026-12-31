/**
 * src/domains/EdgeIntegrationCell/index.ts
 *
 * Edge Integration Cell (EIC) Domain Module for SAP Integration Suite MCP Server.
 *
 * Implements semantic MCP tools, resources, and prompts for:
 *   - Components & Pods (Health, status, metrics, events, runtime parameters, restart)
 *   - Background Jobs & Schedules (Diagnostics, maintenance tasks, cleanup jobs)
 *   - Message Processing Logs (Edge MPLs, error stacks, custom headers, adapter attributes)
 *   - Message Stores & Attachments (Persisted payloads, properties, attachment content)
 *   - Messaging Queues & JMS Broker (Solace/JMS broker status, queue monitoring, retry, move)
 *   - Data Stores & Variables (Local edge payload stores, variables lifecycle)
 *   - Partner Directory (B2B Partners, alternative partners, authorized users, parameters)
 *
 * Requests follow SAP's API definitions in specs/EdgeIntegrationCell.
 */

import { defineDomain } from "../../core/domain.js";
import { catalogTools } from "./tools/catalog.js";
import { operationsTools } from "./tools/operations.js";
import { messagesTools } from "./tools/messages.js";
import { storesTools } from "./tools/stores.js";
import { partnerDirectoryTools } from "./tools/partner-directory.js";
import { permissions } from "./permissions.js";
import { resources } from "./resources.js";
import { prompts } from "./prompts.js";

export * from "./shared.js";

const EdgeIntegrationCellDomain = defineDomain({
  domainKey: "edge-integration-cell",
  tools: [...catalogTools, ...operationsTools, ...messagesTools, ...storesTools, ...partnerDirectoryTools],
  permissions,
  resources,
  prompts,
});

export default EdgeIntegrationCellDomain;
