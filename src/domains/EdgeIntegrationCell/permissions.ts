/**
 * src/domains/EdgeIntegrationCell/permissions.ts
 *
 * The local API of an edge runtime takes a service key of *Process Integration Runtime*, plan `api`,
 * with the role templates of Cloud Integration:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Edge_Integration_Cell/local-odata-api-access-fe61332.md
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/60-Security/tasks-and-permissions-for-cloud-integration-556d557.md
 */

import type { SapPermission } from "../../core/permissions.js";
import { EIC_PATHS, partnerDirectoryRoot } from "./shared.js";

const { COMPONENTS_JOBS, LOCAL_CORE } = EIC_PATHS;

export const permissions: readonly SapPermission[] = [
  {
    name: "IntegrationCellOperationCockpitRead",
    opens: "components and jobs",
    probe: { path: `${COMPONENTS_JOBS}/Components/$count` },
    calls: {
      sap_eic_query_entities: ["Components", "Jobs"],
      sap_eic_manage_component: [
        "list",
        "get",
        "count",
        "list_pods",
        "count_pods",
        "get_pod",
        "pod_events",
        "count_pod_events",
        "pod_metrics",
        "count_pod_metrics",
        "runtime_parameters",
        "count_runtime_parameters",
      ],
      sap_eic_manage_job: ["list", "count", "get", "get_schedule"],
    },
    plans: {
      sap_eic_manage_component: ["restart"],
      sap_eic_manage_job: ["update", "patch", "update_schedule", "patch_schedule", "delete"],
    },
  },
  {
    name: "MonitoringDataRead",
    opens: "message processing logs and message store entries",
    probe: { path: `${LOCAL_CORE}/MessageProcessingLogs`, query: { $top: 1, $select: "MessageGuid" } },
    calls: {
      sap_eic_query_entities: ["MessageProcessingLogs"],
      sap_eic_get_message_processing_logs: "all",
      sap_eic_manage_message_store: [
        "get_entry",
        "list_entry_properties",
        "get_entry_property",
        "list_attachments",
        "get_attachment",
        "list_attachment_properties",
        "get_attachment_property",
      ],
    },
  },
  {
    name: "DataStoresAndQueuesRead",
    opens: "data stores and their entries",
    probe: { path: `${LOCAL_CORE}/DataStores` },
    calls: {
      sap_eic_query_entities: ["DataStores", "DataStoreEntries"],
      sap_eic_manage_data_stores: ["list_data_stores", "get_data_store", "list_entries", "get_entry"],
    },
  },
  {
    name: "DataStoresAndQueuesRead",
    opens: "JMS queues and their messages",
    probe: { path: `${LOCAL_CORE}/JmsBrokers('Broker1')` },
    onSomeTenants: true,
    calls: {
      sap_eic_query_entities: ["MessagingQueues"],
      sap_eic_manage_messaging_queues: ["broker_status", "list_queues", "get_queue", "list_messages", "get_message"],
    },
    plans: { sap_eic_manage_messaging_queues: ["move_messages", "retry_messages", "delete_queue", "delete_message"] },
  },
  {
    name: "DataStorePayloadsRead",
    opens: "variables and the content of data store entries",
    probe: { path: `${LOCAL_CORE}/Variables` },
    calls: {
      sap_eic_query_entities: ["Variables"],
      sap_eic_manage_data_stores: ["list_variables", "get_variable", "get_variable_payload", "get_entry_payload"],
    },
  },
  {
    name: "AuthGroup_TenantPartnerDirectoryConfigurator",
    opens: "partner directory, reading and changing",
    probe: (config) => ({ path: `${partnerDirectoryRoot(config)}/AlternativePartners`, query: { $top: 1 } }),
    calls: {
      sap_eic_query_entities: [
        "Partners",
        "AlternativePartners",
        "AuthorizedUsers",
        "StringParameters",
        "BinaryParameters",
      ],
      sap_eic_manage_partner_directory: "all",
    },
  },
  {
    // For JMS messages SAP names the role collection PI_Business_Expert, which this role belongs to.
    // https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/managing-messages-stored-in-queues-6733197.md
    name: "MessagePayloadsRead",
    opens: "content of message store entries and JMS messages",
    calls: {
      sap_eic_manage_message_store: ["get_entry_payload", "get_attachment_payload"],
      sap_eic_manage_messaging_queues: ["get_message_payload"],
    },
  },
  {
    name: "IntegrationCellOperationCockpitWrite",
    opens: "restarts and changes to jobs",
    calls: {
      sap_eic_manage_component: ["restart"],
      sap_eic_manage_job: ["create", "update", "patch", "update_schedule", "patch_schedule", "delete"],
    },
  },
  {
    // SAP names this role for retrying; for moving messages it names none.
    name: "QueuesRetry",
    opens: "retrying and moving JMS messages",
    calls: { sap_eic_manage_messaging_queues: ["retry_messages", "move_messages"] },
  },
  {
    name: "DataStoresAndQueuesDelete",
    opens: "deletion of JMS queues and messages",
    calls: { sap_eic_manage_messaging_queues: ["delete_queue", "delete_message"] },
  },
];
