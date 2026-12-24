/**
 * src/domains/APIManagement/index.ts
 *
 * API Management (APIM) Domain Module for SAP Integration Suite MCP Server.
 *
 * Implements semantic MCP tools, resources, and prompts for:
 *   - API Proxies (Proxy inspection, endpoint mappings, policies, create/delete)
 *   - API Products (Catalog management, bundle proxies, quota & access scopes)
 *   - API Providers (Backend connection destinations, hosts, SSL configuration)
 *   - Key-Value Maps (KVM secure configuration store, entry values)
 *   - Developer Applications (App keys, credentials, subscriptions)
 *   - Analytics & Metrics (Traffic volumes, error rates, latency analysis)
 *   - Certificate Stores (Keystores, truststores, certificates)
 *
 * Requests follow SAP's API definitions in specs/APIManagement.
 */

import { defineDomain } from "../../core/domain.js";
import { catalogTools } from "./tools/catalog.js";
import { apisTools } from "./tools/apis.js";
import { keysTools } from "./tools/keys.js";
import { operationsTools } from "./tools/operations.js";
import { permissions } from "./permissions.js";
import { resources } from "./resources.js";
import { prompts } from "./prompts.js";

export * from "./shared.js";

const APIManagementDomain = defineDomain({
  domainKey: "api-management",
  tools: [...catalogTools, ...apisTools, ...keysTools, ...operationsTools],
  permissions,
  resources,
  prompts,
});

export default APIManagementDomain;
