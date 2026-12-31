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
    sameAs: ["sap_oc_manage_connector:list"],
    load: async (client) => {
      const res = await client.get(resolveOcPath("elements"), { pageSize: 50 });

      return res.data;
    },
  },
  {
    name: "oc-instances",
    uri: "sap://oc/instances",
    label: "connector instances",
    sameAs: ["sap_oc_manage_instance:list"],
    load: async (client) => {
      const res = await client.get(resolveOcPath("instances"), { pageSize: 50 });

      return res.data;
    },
  },
  {
    name: "oc-vdrs",
    uri: "sap://oc/vdrs",
    label: "VDRs",
    sameAs: ["sap_oc_manage_vdr:list"],
    load: async (client) => {
      const res = await client.get(resolveOcPath("vdrs"), { pageSize: 50 });

      return res.data;
    },
  },
  {
    name: "oc-hubs",
    uri: "sap://oc/hubs",
    label: "hubs",
    sameAs: ["sap_oc_manage_hub:list"],
    load: async (client) => {
      const res = await client.get(resolveOcPath("hubs"));

      return res.data;
    },
  },
];
