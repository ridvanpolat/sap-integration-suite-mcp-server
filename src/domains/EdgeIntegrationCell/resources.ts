/**
 * src/domains/EdgeIntegrationCell/resources.ts
 *
 * MCP resources of the domain (read-only snapshots).
 */

import { EIC_PATHS } from "./shared.js";
import type { ResourceDefinition } from "../../core/domain.js";

export const resources: ResourceDefinition[] = [
  {
    name: "eic-components",
    uri: "sap://eic/components",
    label: "EIC components",
    sameAs: ["sap_eic_query_entities", "sap_eic_manage_component:list"],
    load: async (client) => {
      const res = await client.get(`${EIC_PATHS.COMPONENTS_JOBS}/Components?$expand=Pods`);

      return res.data;
    },
  },
  {
    name: "eic-jobs",
    uri: "sap://eic/jobs",
    label: "EIC jobs",
    sameAs: ["sap_eic_query_entities", "sap_eic_manage_job:list"],
    load: async (client) => {
      const res = await client.get(`${EIC_PATHS.COMPONENTS_JOBS}/Jobs?$expand=Schedule`);

      return res.data;
    },
  },
  {
    name: "eic-queues",
    uri: "sap://eic/queues",
    label: "EIC queues",
    sameAs: ["sap_eic_query_entities", "sap_eic_manage_messaging_queues:list_queues"],
    load: async (client) => {
      const res = await client.get(`${EIC_PATHS.LOCAL_CORE}/MessagingQueues`);

      return res.data;
    },
  },
  {
    name: "eic-failed-messages",
    uri: "sap://eic/failed-messages",
    label: "EIC failed messages",
    sameAs: ["sap_eic_query_entities", "sap_eic_get_message_processing_logs:list"],
    load: async (client) => {
      const res = await client.get(
        `${EIC_PATHS.LOCAL_CORE}/MessageProcessingLogs?$filter=Status eq 'FAILED'&$top=20&$orderby=LogEnd desc`,
      );

      return res.data;
    },
  },
  {
    name: "eic-data-stores",
    uri: "sap://eic/data-stores",
    label: "EIC data stores",
    sameAs: ["sap_eic_query_entities", "sap_eic_manage_data_stores:list_data_stores"],
    load: async (client) => {
      const res = await client.get(`${EIC_PATHS.LOCAL_CORE}/DataStores`);

      return res.data;
    },
  },
];
