/**
 * src/domains/APIManagement/resources.ts
 *
 * MCP resources of the domain (read-only snapshots).
 */

import { resolvePath } from "./shared.js";
import type { ResourceDefinition } from "../../core/domain.js";

export const resources: ResourceDefinition[] = [
  {
    name: "apim-proxies",
    uri: "sap://apim/proxies",
    label: "API proxies",
    sameAs: ["sap_apim_query_entities"],
    load: async (client) => {
      const path = resolvePath("APIProxies");
      const res = await client.get(path, { $top: 50, $select: "name,title,life_cycle,service_code" });

      return res.data;
    },
  },
  {
    name: "apim-products",
    uri: "sap://apim/products",
    label: "API products",
    sameAs: ["sap_apim_query_entities"],
    load: async (client) => {
      const path = resolvePath("APIProducts");
      const res = await client.get(path, { $top: 50, $select: "name,title,isPublished,scope,quotaCount" });

      return res.data;
    },
  },
  {
    name: "apim-providers",
    uri: "sap://apim/providers",
    label: "API providers",
    sameAs: ["sap_apim_query_entities"],
    load: async (client) => {
      const path = resolvePath("APIProviders");
      const res = await client.get(path, { $top: 50, $select: "name,title,host,port,authType,useSSL" });

      return res.data;
    },
  },
];
