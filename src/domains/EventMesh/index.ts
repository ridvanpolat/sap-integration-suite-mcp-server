/**
 * src/domains/EventMesh/index.ts
 *
 * Event Mesh Domain Module for SAP Integration Suite MCP Server.
 *
 * Implements semantic MCP tools, resources, and prompts for:
 *   - Queue Management (List, inspect metrics, create, update, purge, delete)
 *   - Queue Subscriptions to Topics (Subscribe queues to topic patterns, unsubscribe)
 *   - Messaging (Synchronous publishing to queues/topics, consumption, auto-ack)
 *   - CloudEvents (Publish CloudEvents structured messages)
 *   - Webhook Subscriptions (Push config, endpoint verification handshakes, state management)
 *   - Webhook Credentials (Inspect credentials and reference statuses)
 *
 * Requests follow SAP's API definitions in specs/EventMesh.
 */

import { defineDomain } from "../../core/domain.js";
import { queuesTools } from "./tools/queues.js";
import { messagingTools } from "./tools/messaging.js";
import { webhooksTools } from "./tools/webhooks.js";
import { permissions } from "./permissions.js";
import { resources } from "./resources.js";
import { prompts } from "./prompts.js";

export * from "./shared.js";

const EventMeshDomain = defineDomain({
  domainKey: "event-mesh",
  tools: [...queuesTools, ...messagingTools, ...webhooksTools],
  permissions,
  resources,
  prompts,
});

export default EventMeshDomain;
