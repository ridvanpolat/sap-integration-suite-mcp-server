/**
 * src/domains/CloudIntegration/resources.ts
 *
 * MCP resources of the domain (read-only snapshots).
 */

import type { ResourceDefinition } from "../../core/domain.js";

/** SAP offers no `$select` for packages, so the server leaves out the rest, such as long descriptions. */
const PACKAGE_FIELDS = ["Id", "Name", "Version", "ShortText"];

export const resources: ResourceDefinition[] = [
  {
    name: "cpi-packages",
    uri: "sap://cpi/packages",
    label: "packages",
    sameAs: ["sap_cpi_query_entities"],
    load: async (client) => {
      const { data } = await client.get<unknown>("/api/v1/IntegrationPackages?$top=50");
      if (!Array.isArray(data)) return data;
      return (data as Array<Record<string, unknown> | null>).map((entry) =>
        Object.fromEntries(PACKAGE_FIELDS.map((name) => [name, entry?.[name]])),
      );
    },
  },
  {
    name: "cpi-runtime-artifacts",
    uri: "sap://cpi/runtime-artifacts",
    label: "runtime artifacts",
    sameAs: ["sap_cpi_query_entities", "sap_cpi_manage_runtime_artifact:list"],
    load: async (client) => {
      const res = await client.get("/api/v1/IntegrationRuntimeArtifacts?$top=50&$select=Id,Name,Version,Status");

      return res.data;
    },
  },
  {
    name: "cpi-failed-messages",
    uri: "sap://cpi/failed-messages",
    label: "failed messages",
    sameAs: ["sap_cpi_query_entities", "sap_cpi_get_message_processing_logs"],
    load: async (client) => {
      const res = await client.get(
        "/api/v1/MessageProcessingLogs?$filter=Status eq 'FAILED'&$top=20&$orderby=LogStart desc",
      );

      return res.data;
    },
  },
];
