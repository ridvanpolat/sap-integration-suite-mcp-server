/**
 * src/domains/OpenConnectors/resources.ts
 *
 * MCP resources of the domain (read-only snapshots).
 */

import { resolveOcPath } from "./shared.js";
import type { ResourceDefinition } from "../../core/domain.js";

export const resources: ResourceDefinition[] = [
  {
    name: "oc-elements",
    uri: "sap://oc/elements",
    label: "connectors",
    load: async (client) => {
      const res = await client.get(resolveOcPath("elements"), { pageSize: 50 });

      return res.data;
    },
  },
  {
    name: "oc-instances",
    uri: "sap://oc/instances",
    label: "connector instances",
    load: async (client) => {
      const res = await client.get(resolveOcPath("instances"), { pageSize: 50 });

      return res.data;
    },
  },
  {
    name: "oc-vdrs",
    uri: "sap://oc/vdrs",
    label: "VDRs",
    load: async (client) => {
      const res = await client.get(resolveOcPath("vdrs"), { pageSize: 50 });

      return res.data;
    },
  },
  {
    name: "oc-hubs",
    uri: "sap://oc/hubs",
    label: "hubs",
    load: async (client) => {
      const res = await client.get(resolveOcPath("hubs"));

      return res.data;
    },
  },
];
