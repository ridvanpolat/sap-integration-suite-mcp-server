/**
 * src/domains/CloudIntegration/permissions.ts
 *
 * Role templates on Cloud Foundry, as a service key of *Process Integration Runtime*, plan `api`,
 * takes them. SAP names them for each task and for each API:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/60-Security/tasks-and-permissions-for-cloud-integration-556d557.md
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/message-stores-1aab5e9.md
 */

import type { SapPermission } from "../../core/permissions.js";
import { externalLoggingPath } from "./tools/message-basis.js";

const MONITORING = [
  "IntegrationRuntimeArtifacts",
  "MessageProcessingLogs",
  "KeystoreEntries",
  "UserCredentials",
  "CertificateUserMappings",
];
const PARTNERS = ["Partners", "AuthorizedUsers", "AlternativePartners"];
const DATA_STORES = ["DataStores", "DataStoreEntries"];

export const permissions: readonly SapPermission[] = [
  {
    name: "MonitoringDataRead",
    opens: "message processing logs, deployed artifacts, security material",
    probe: { path: "/api/v1/MessageProcessingLogs", query: { $top: 1, $select: "MessageGuid" } },
    calls: {
      sap_cpi_query_entities: MONITORING,
      sap_cpi_get_entity: MONITORING,
      sap_cpi_manage_runtime_artifact: ["list", "get_status", "get_error_info"],
      sap_cpi_get_message_processing_logs: "all",
      sap_cpi_manage_security_material: "all",
      sap_cpi_find_messages_by_business_key: "all",
      sap_cpi_summarize_failures: "all",
      sap_cpi_get_process_health: "all",
      sap_cpi_list_ended_messages: "all",
      sap_cpi_check_expiring_security_material: "all",
      sap_cpi_list_recent_changes: "all",
      sap_cpi_describe_integration_flow: "all",
    },
    plans: { sap_cpi_manage_designtime_artifact: ["deploy"], sap_cpi_manage_runtime_artifact: ["undeploy"] },
  },
  {
    // SAP names the role for the page of the monitor; the API is documented for Neo only.
    // https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/creating-a-custom-role-collection-for-fine-grained-access-control-4a26b60.md
    name: "MonitoringDataRead",
    opens: "HTTP access log",
    probe: { path: "/api/v1/LogFiles", query: { $top: 1, $select: "Name", $filter: "LogFileType eq 'http'" } },
    onSomeTenants: true,
    calls: { sap_cpi_get_inbound_access_log: "all" },
  },
  {
    name: "ExternalLoggingActivationRead",
    opens: "state of External Logging",
    probe: (config) => ({ path: externalLoggingPath(config) }),
    onSomeTenants: true,
    optional: true,
    calls: {
      sap_cpi_find_messages_by_business_key: "all",
      sap_cpi_summarize_failures: "all",
      sap_cpi_get_process_health: "all",
      sap_cpi_list_ended_messages: "all",
      sap_cpi_describe_integration_flow: "all",
    },
  },
  {
    name: "WorkspacePackagesRead",
    opens: "packages and design-time artifacts",
    probe: { path: "/api/v1/IntegrationPackages", query: { $top: 1 } },
    calls: {
      sap_cpi_query_entities: ["IntegrationPackages"],
      sap_cpi_get_entity: ["IntegrationPackages", "IntegrationDesigntimeArtifacts"],
      sap_cpi_manage_package: ["get", "list_artifacts"],
      sap_cpi_manage_designtime_artifact: ["list", "get", "configurations"],
      sap_cpi_describe_integration_flow: "all",
      // SAP names no role for its design guidelines.
      sap_cpi_check_artifact: ["check_guidelines", "guideline_results"],
      sap_cpi_read_artifact_content: "all",
      sap_cpi_change_artifact_content: "all",
    },
    plans: {
      sap_cpi_manage_package: ["create", "update", "delete"],
      sap_cpi_manage_designtime_artifact: ["deploy"],
      sap_cpi_change_artifact_content: "all",
    },
  },
  {
    name: "WorkspacePackagesRead",
    opens: "what a deployment says about the version that it deploys",
    probe: { path: "/api/v1/IntegrationPackages", query: { $top: 1 } },
    optional: true,
    calls: { sap_cpi_manage_designtime_artifact: ["deploy"] },
  },
  {
    name: "DataStoresAndQueuesRead",
    opens: "data stores and their entries",
    probe: { path: "/api/v1/DataStores" },
    calls: {
      sap_cpi_query_entities: DATA_STORES,
      sap_cpi_get_entity: DATA_STORES,
      sap_cpi_manage_data_store: ["data_store"],
    },
  },
  {
    name: "DataStoresAndQueuesRead",
    opens: "JMS queues and their messages",
    probe: { path: "/api/v1/JmsBrokers('Broker1')" },
    // Only a tenant with messaging activated has a broker.
    onSomeTenants: true,
    calls: {
      sap_cpi_manage_messaging_queues: ["broker_status", "list_queues", "get_queue", "list_messages", "get_message"],
    },
    plans: { sap_cpi_manage_messaging_queues: ["move_messages", "retry_messages", "delete_queue", "delete_message"] },
  },
  {
    name: "DataStorePayloadsRead",
    opens: "variables",
    probe: { path: "/api/v1/Variables" },
    calls: {
      sap_cpi_query_entities: ["Variables"],
      sap_cpi_get_entity: ["Variables"],
      sap_cpi_manage_data_store: ["variable"],
    },
  },
  {
    // https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/partner-directory-0fe80dc.md
    name: "AuthGroup_TenantPartnerDirectoryConfigurator",
    opens: "partner directory, reading and changing",
    probe: { path: "/api/v1/AlternativePartners", query: { $top: 1 } },
    calls: {
      sap_cpi_query_entities: PARTNERS,
      // SAP publishes no request for a single partner.
      sap_cpi_get_entity: PARTNERS.filter((entity) => entity !== "Partners"),
      sap_cpi_manage_partner_directory: "all",
    },
  },
  {
    // For JMS messages SAP names the role collection PI_Business_Expert, which this role belongs to.
    // https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/managing-messages-stored-in-queues-6733197.md
    name: "MessagePayloadsRead",
    opens: "content of JMS messages",
    calls: { sap_cpi_manage_messaging_queues: ["get_message_payload"] },
  },
  {
    name: "WorkspacePackagesEdit",
    opens: "changes to packages and to the content of artifacts",
    calls: {
      sap_cpi_manage_package: ["create", "update", "delete"],
      sap_cpi_change_artifact_content: [
        "create",
        "add_resource",
        "replace_resource",
        "delete_resource",
        "save_version",
      ],
    },
  },
  {
    name: "WorkspacePackagesConfigure",
    opens: "changes of externalized parameters",
    calls: { sap_cpi_change_artifact_content: ["set_parameter"] },
  },
  {
    // SAP names this role for deploying; for reading how a deployment went it names none.
    name: "WorkspaceArtifactsDeploy",
    opens: "deployment",
    calls: {
      sap_cpi_manage_designtime_artifact: ["deploy", "deploy_status"],
      sap_cpi_check_artifact: ["validate"],
    },
  },
  {
    name: "MonitoringArtifactsDeploy",
    opens: "undeployment",
    calls: { sap_cpi_manage_runtime_artifact: ["undeploy"] },
  },
  {
    // SAP names this role for retrying; for moving messages it names none.
    name: "QueuesRetry",
    opens: "retrying and moving JMS messages",
    calls: { sap_cpi_manage_messaging_queues: ["retry_messages", "move_messages"] },
  },
  {
    name: "DataStoresAndQueuesDelete",
    opens: "deletion of data store entries, variables, JMS queues and their messages",
    calls: {
      sap_cpi_manage_data_store: ["delete_entry"],
      sap_cpi_manage_messaging_queues: ["delete_queue", "delete_message"],
    },
  },
];
