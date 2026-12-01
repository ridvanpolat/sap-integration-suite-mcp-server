/**
 * src/domains/IntegrationAssessment/resources.ts
 *
 * MCP resources of the domain (read-only snapshots).
 */

import { IA_PATHS, resolveIaPath } from "./shared.js";
import type { ResourceDefinition } from "../../core/domain.js";

export const resources: ResourceDefinition[] = [
  {
    name: "ia-applications",
    uri: "sap://ia/applications",
    label: "IA applications",
    load: async (client) => {
      const path = resolveIaPath("Application", IA_PATHS.ENTITIES);
      const res = await client.get(`${path}?$top=50&$expand=Vendor`);

      return res.data;
    },
  },
  {
    name: "ia-technologies",
    uri: "sap://ia/technologies",
    label: "IA technologies",
    load: async (client) => {
      const path = resolveIaPath("Technology", IA_PATHS.ENTITIES);
      const res = await client.get(`${path}?$top=50&$expand=TechnologyStyles,TechnologyDomains`);

      return res.data;
    },
  },
  {
    name: "ia-requests",
    uri: "sap://ia/requests",
    label: "IA requests",
    load: async (client) => {
      const path = resolveIaPath("Request", IA_PATHS.ENTITIES);
      const res = await client.get(`${path}?$top=20&$expand=RequestLineItems`);

      return res.data;
    },
  },
  {
    name: "ia-patterns",
    uri: "sap://ia/patterns",
    label: "IA integration patterns",
    load: async (client) => {
      const path = resolveIaPath("IntegrationPattern", IA_PATHS.ENTITIES);
      const res = await client.get(`${path}?$top=50&$expand=Domain,Style`);

      return res.data;
    },
  },
];
