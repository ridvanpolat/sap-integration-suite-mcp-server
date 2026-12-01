/**
 * src/domains/CloudIntegration/resources.ts
 *
 * MCP resources of the domain (read-only snapshots).
 */

import type { ResourceDefinition } from "../../core/domain.js";

export const resources: ResourceDefinition[] = [
  {
    name: "cpi-packages",
    uri: "sap://cpi/packages",
    label: "packages",
    load: async (client) => {
      const res = await client.get("/api/v1/IntegrationPackages?$top=50&$select=Id,Name,Version,ShortText");

      return res.data;
    },
  },
  {
    name: "cpi-runtime-artifacts",
    uri: "sap://cpi/runtime-artifacts",
    label: "runtime artifacts",
    load: async (client) => {
      const res = await client.get("/api/v1/IntegrationRuntimeArtifacts?$top=50&$select=Id,Name,Version,Status");

      return res.data;
    },
  },
  {
    name: "cpi-failed-messages",
    uri: "sap://cpi/failed-messages",
    label: "failed messages",
    load: async (client) => {
      const res = await client.get(
        "/api/v1/MessageProcessingLogs?$filter=Status eq 'FAILED'&$top=20&$orderby=LogStart desc",
      );

      return res.data;
    },
  },
];
