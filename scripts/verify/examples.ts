/**
 * scripts/verify/examples.ts
 *
 * Where a call gets its keys from: something that exists on the tenant, taken from the result of an
 * earlier call. The values stay in memory and never reach the report.
 */

import { CPI_ENTITY_KEYS } from "../../src/domains/CloudIntegration/shared.js";
import { ARTIFACT_TYPES } from "../../src/domains/CloudIntegration/tools/artifact-files.js";
import { CHECKED } from "../../src/domains/CloudIntegration/tools/guidelines.js";
import { DAY_MS } from "../../src/domains/CloudIntegration/tools/time-window.js";

export type Args = Readonly<Record<string, unknown>>;
/** One entry of a result; a list of names has texts as entries. */
export type Entry = Readonly<Record<string, unknown>>;
type Field = string | ((entry: Entry, args: Args) => unknown);

export interface Example {
  /** The earlier call, as tool and choices; `{name}` stands for that argument of the new call. */
  readonly from?: string;
  /** Property that holds the entries when the result itself isn't the list. */
  readonly list?: string;
  /** Parameter → field of an entry. Other parameters of the same tool are taken over from the earlier call. */
  readonly take: Readonly<Record<string, Field>>;
}

/** SAP's key predicate of an entity, as sap_cpi_get_entity takes it. */
const cpiKey: Field = (entry, { entity }) => {
  const names = CPI_ENTITY_KEYS[entity as keyof typeof CPI_ENTITY_KEYS];
  if (names.length === 0) return entry["Pid"];
  if (names.some((name) => typeof entry[name] !== "string")) return undefined;
  return names.map((name) => `${name}='${String(entry[name]).replaceAll("'", "''")}'`).join(",");
};

const nameOrText: Field = (entry) => (typeof entry === "string" ? entry : entry["name"]);
const textIn = (entry: Entry, name: string) => (typeof entry[name] === "string" && entry[name]) || undefined;
/** What the log says about a message, as a filter for others like it. */
const likeThis: Field = (entry) => {
  const filter = {
    sender: textIn(entry, "Sender"),
    receiver: textIn(entry, "Receiver"),
    applicationMessageType: textIn(entry, "ApplicationMessageType"),
  };
  return Object.values(filter).some(Boolean) ? filter : undefined;
};
const withThisHeader: Field = (entry) => {
  const [name, value] = [textIn(entry, "Name"), textIn(entry, "Value")];
  return name && value && !`${name}${value}`.includes("'") ? { customHeader: { name, value } } : undefined;
};
const daysAgo = (days: number) => () => new Date(Date.now() - days * DAY_MS).toISOString();

/** SAP's type of what is deployed, as the tools for content name it. */
const artifactType: Field = ({ Type: type }) => ARTIFACT_TYPES.find((kind) => kind.toUpperCase() === type);
/** SAP has design guidelines for some of them only. */
const checkedType: Field = ({ Type: type }) => CHECKED.find((kind) => kind.toUpperCase() === type);

const STORE = { dataStoreName: "DataStoreName", integrationFlow: "IntegrationFlow", type: "Type" };
const VARIABLE = { integrationFlow: "IntegrationFlow" };
const PARAMETER = { pid: "Pid", id: "Id" };

/**
 * Per tool, or per tool and choices where the choices differ: from the general to the specific. The
 * most specific example that the tenant has is used.
 */
export const EXAMPLES: Readonly<Record<string, readonly Example[]>> = {
  sap_cpi_get_entity: [{ from: "sap_cpi_query_entities {entity}", take: { id: cpiKey } }],
  "sap_cpi_get_entity IntegrationDesigntimeArtifacts": [
    { from: "sap_cpi_manage_package list_artifacts", take: { id: cpiKey } },
  ],
  sap_cpi_manage_package: [{ from: "sap_cpi_query_entities IntegrationPackages", take: { packageId: "Id" } }],
  sap_cpi_manage_designtime_artifact: [
    { from: "sap_cpi_query_entities IntegrationPackages", take: { packageId: "Id" } },
    {
      from: "sap_cpi_manage_package list_artifacts",
      take: { packageId: "PackageId", artifactId: "Id", version: "Version" },
    },
  ],
  sap_cpi_manage_runtime_artifact: [
    { from: "sap_cpi_query_entities IntegrationRuntimeArtifacts", take: { artifactId: "Id" } },
  ],
  sap_cpi_get_process_health: [
    { from: "sap_cpi_query_entities IntegrationRuntimeArtifacts", take: { integrationFlowId: "Id" } },
  ],
  sap_cpi_describe_integration_flow: [
    { from: "sap_cpi_query_entities IntegrationRuntimeArtifacts", take: { integrationFlowId: "Id" } },
  ],
  sap_cpi_read_artifact_content: [
    {
      from: "sap_cpi_query_entities IntegrationRuntimeArtifacts",
      take: { artifactType, artifactId: "Id", otherVersion: "Version" },
    },
  ],
  "sap_cpi_read_artifact_content read": [
    {
      from: "sap_cpi_read_artifact_content list",
      list: "files",
      take: { path: (file) => (file["readable"] === true ? file["path"] : undefined) },
    },
  ],
  sap_cpi_check_artifact: [
    {
      from: "sap_cpi_query_entities IntegrationRuntimeArtifacts",
      take: { artifactType: checkedType, artifactId: "Id" },
    },
  ],
  sap_cpi_get_message_processing_logs: [
    { from: "sap_cpi_get_message_processing_logs list", take: { messageGuid: "MessageGuid" } },
  ],
  "sap_cpi_get_message_processing_logs error_info": [
    { from: "sap_cpi_get_message_processing_logs list, status FAILED", take: { messageGuid: "MessageGuid" } },
  ],
  "sap_cpi_find_messages_by_business_key application_message_id": [
    { from: "sap_cpi_get_message_processing_logs list", take: { key: "ApplicationMessageId" } },
  ],
  "sap_cpi_find_messages_by_business_key correlation_id": [
    { from: "sap_cpi_get_message_processing_logs list", take: { key: "CorrelationId" } },
  ],
  "sap_cpi_find_messages_by_business_key message_guid": [
    { from: "sap_cpi_get_message_processing_logs list", take: { key: "MessageGuid" } },
  ],
  "sap_cpi_find_messages_by_business_key custom_header": [
    { from: "sap_cpi_get_message_processing_logs custom_headers", take: { headerName: "Name", key: "Value" } },
  ],
  "sap_cpi_summarize_failures by sender, receiver and type": [
    { from: "sap_cpi_get_message_processing_logs list", take: { messageFilter: likeThis } },
  ],
  "sap_cpi_summarize_failures by a custom header": [
    { from: "sap_cpi_get_message_processing_logs custom_headers", take: { messageFilter: withThisHeader } },
  ],
  "sap_cpi_list_ended_messages with a custom header": [
    {
      from: "sap_cpi_get_message_processing_logs custom_headers",
      take: { headerNames: ({ Name: name }) => (name ? [name] : undefined) },
    },
  ],
  sap_cpi_get_inbound_access_log: [
    {
      from: "sap_cpi_get_inbound_access_log",
      list: "files",
      take: { fileName: "fileName", application: "application" },
    },
  ],
  sap_cpi_manage_messaging_queues: [
    { from: "sap_cpi_manage_messaging_queues list_queues", list: "queues", take: { queueName: "queueName" } },
    {
      from: "sap_cpi_manage_messaging_queues list_messages",
      list: "messages",
      take: { jmsMessageId: "jmsMessageId" },
    },
  ],
  "sap_cpi_manage_data_store data_store get_entry": [
    { from: "sap_cpi_manage_data_store data_store list_entries", take: { ...STORE, entryId: "Id" } },
  ],
  "sap_cpi_manage_data_store data_store list_entries, one store": [
    { from: "sap_cpi_manage_data_store data_store list_stores", take: STORE },
  ],
  "sap_cpi_manage_data_store variable get_entry": [
    { from: "sap_cpi_manage_data_store variable list_entries", take: { ...VARIABLE, entryId: "VariableName" } },
  ],
  "sap_cpi_manage_security_material keystore get": [
    { from: "sap_cpi_manage_security_material keystore list", take: { alias: "Alias" } },
  ],
  "sap_cpi_manage_security_material user_credentials get": [
    { from: "sap_cpi_manage_security_material user_credentials list", take: { alias: "Name" } },
  ],
  "sap_cpi_manage_security_material certificate_mappings get": [
    { from: "sap_cpi_manage_security_material certificate_mappings list", take: { alias: "Id" } },
  ],
  "sap_cpi_manage_partner_directory partners get": [
    { from: "sap_cpi_manage_partner_directory partners list", take: { pid: "Pid" } },
  ],
  "sap_cpi_manage_partner_directory parameters get": [
    { from: "sap_cpi_manage_partner_directory parameters list", take: PARAMETER },
  ],
  "sap_cpi_manage_partner_directory parameters get, binary": [
    { from: "sap_cpi_manage_partner_directory parameters list, binary", take: PARAMETER },
  ],
  "sap_cpi_manage_partner_directory authorized_users get": [
    { from: "sap_cpi_manage_partner_directory authorized_users list", take: { pid: "Pid", id: "User" } },
  ],
  "sap_cpi_manage_partner_directory alternative_partners get": [
    {
      from: "sap_cpi_manage_partner_directory alternative_partners list",
      take: { pid: "Pid", id: "Id", agency: "Agency", scheme: "Scheme" },
    },
  ],

  sap_apim_manage_proxy: [{ from: "sap_apim_query_entities APIProxies", take: { name: "name" } }],
  sap_apim_manage_product: [{ from: "sap_apim_query_entities APIProducts", take: { name: "name" } }],
  sap_apim_manage_provider: [{ from: "sap_apim_query_entities APIProviders", take: { name: "name" } }],
  sap_apim_manage_application: [{ from: "sap_apim_query_entities Applications", take: { appName: "id" } }],
  sap_apim_manage_key_value_map: [
    { from: "sap_apim_query_entities KeyMapEntries", take: { mapName: "name" } },
    { from: "sap_apim_manage_key_value_map list_entries", take: { keyName: "name" } },
  ],
  sap_apim_manage_certificate_store: [
    { from: "sap_apim_manage_certificate_store {storeType} list_stores", take: { storeName: "name" } },
  ],

  sap_em_manage_queue: [{ from: "sap_em_manage_queue list", take: { queueName: "name" } }],
  sap_em_manage_queue_subscription: [{ from: "sap_em_manage_queue list", take: { queueName: "name" } }],
  sap_em_manage_webhook_subscription: [
    { from: "sap_em_manage_webhook_subscription list", take: { subscriptionName: "name" } },
  ],
  sap_em_manage_webhook_credentials: [
    { from: "sap_em_manage_webhook_credentials list", take: { credentialName: "name" } },
  ],

  sap_ia_get_entity: [{ from: "sap_ia_query_entities {entity}", take: { id: "Id" } }],

  sap_oc_manage_connector: [
    { from: "sap_oc_manage_connector list", take: { keyOrId: "key" } },
    { from: "sap_oc_manage_connector get_objects", take: { objectName: nameOrText } },
  ],
  sap_oc_manage_instance: [{ from: "sap_oc_manage_instance list", take: { instanceId: "id" } }],
  sap_oc_manage_vdr: [{ from: "sap_oc_manage_vdr list", take: { vdrId: "id", vdrName: nameOrText } }],
  sap_oc_manage_formula: [
    { from: "sap_oc_manage_formula list", take: { formulaId: "id" } },
    { from: "sap_oc_manage_formula list_instances", take: { instanceId: "id" } },
    { from: "sap_oc_manage_formula list_executions", take: { executionId: "id" } },
  ],
  sap_oc_manage_hub: [{ from: "sap_oc_manage_hub list", take: { hubKey: "key" } }],
  sap_oc_manage_job: [{ from: "sap_oc_manage_job list", take: { jobId: "id" } }],
  sap_oc_get_usage_analytics: [{ take: { from: daysAgo(1), to: daysAgo(0) } }],

  sap_eic_manage_component: [
    { from: "sap_eic_manage_component list", take: { componentId: "ID" } },
    { from: "sap_eic_manage_component list_pods", take: { podName: "Name" } },
  ],
  sap_eic_manage_job: [{ from: "sap_eic_manage_job list", take: { jobId: "Id" } }],
  sap_eic_get_message_processing_logs: [
    { from: "sap_eic_get_message_processing_logs list", take: { messageGuid: "MessageGuid" } },
  ],
  sap_eic_manage_message_store: [
    { from: "sap_eic_get_message_processing_logs message_store_entries", take: { entryId: "Id" } },
    { from: "sap_eic_manage_message_store list_attachments", take: { attachmentId: "Id" } },
  ],
  "sap_eic_manage_message_store get_entry_property": [
    { from: "sap_eic_manage_message_store list_entry_properties", take: { propertyName: "Name" } },
  ],
  "sap_eic_manage_message_store get_attachment_property": [
    { from: "sap_eic_manage_message_store list_attachment_properties", take: { propertyName: "Name" } },
  ],
  sap_eic_manage_messaging_queues: [
    { from: "sap_eic_manage_messaging_queues list_queues", take: { queueName: "queueName" } },
    { from: "sap_eic_manage_messaging_queues list_messages", take: { jmsMessageId: "jmsMessageId" } },
  ],
  sap_eic_manage_data_stores: [
    { from: "sap_eic_manage_data_stores list_data_stores", take: STORE },
    { from: "sap_eic_manage_data_stores list_entries", take: { ...STORE, entryId: "Id" } },
  ],
  "sap_eic_manage_data_stores get_variable": [
    { from: "sap_eic_manage_data_stores list_variables", take: { ...VARIABLE, variableName: "VariableName" } },
  ],
  "sap_eic_manage_data_stores get_variable_payload": [
    { from: "sap_eic_manage_data_stores list_variables", take: { ...VARIABLE, variableName: "VariableName" } },
  ],
  "sap_eic_manage_partner_directory get_alternative_partner": [
    {
      from: "sap_eic_manage_partner_directory list_alternative_partners",
      take: { hexagency: "Hexagency", hexscheme: "Hexscheme", hexid: "Hexid" },
    },
  ],
  "sap_eic_manage_partner_directory get_authorized_user": [
    { from: "sap_eic_manage_partner_directory list_authorized_users", take: { user: "User" } },
  ],
  "sap_eic_manage_partner_directory get_string_parameter": [
    { from: "sap_eic_manage_partner_directory list_string_parameters", take: PARAMETER },
  ],
  "sap_eic_manage_partner_directory get_binary_parameter": [
    { from: "sap_eic_manage_partner_directory list_binary_parameters", take: PARAMETER },
  ],
};

/** Calls that send another request than the choices of the tool show. */
export const MORE_CALLS: ReadonlyArray<{
  readonly tool: string;
  readonly choice: string;
  readonly args: Args;
  /** The call only differs through its example. */
  readonly needsExample?: boolean;
}> = [
  {
    tool: "sap_cpi_get_message_processing_logs",
    choice: "list, status FAILED",
    args: { detail: "list", status: "FAILED" },
  },
  {
    tool: "sap_cpi_manage_data_store",
    choice: "data_store list_entries, one store",
    args: { storeType: "data_store", action: "list_entries" },
    needsExample: true,
  },
  {
    tool: "sap_cpi_manage_partner_directory",
    choice: "parameters list, binary",
    args: { category: "parameters", action: "list", parameterType: "binary" },
  },
  {
    tool: "sap_cpi_manage_partner_directory",
    choice: "parameters get, binary",
    args: { category: "parameters", action: "get", parameterType: "binary" },
  },
  { tool: "sap_cpi_get_inbound_access_log", choice: "one file", args: {}, needsExample: true },
  { tool: "sap_cpi_list_ended_messages", choice: "with a custom header", args: {}, needsExample: true },
  { tool: "sap_cpi_summarize_failures", choice: "by sender, receiver and type", args: {}, needsExample: true },
  { tool: "sap_cpi_summarize_failures", choice: "by a custom header", args: {}, needsExample: true },
  {
    tool: "sap_ia_get_entity",
    choice: "Application, its ApplicationInstances",
    args: { entity: "Application", navigationProperty: "ApplicationInstances" },
  },
];
