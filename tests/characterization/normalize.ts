/**
 * tests/characterization/normalize.ts
 *
 * The Phase 0 golden files under __golden__/phase0 are immutable (their
 * SHA-256 digests are listed in the review report). Every intended,
 * client-observable difference introduced later is listed here with its
 * justification and implemented either as a normalization applied to both
 * sides of the comparison, or as an expected record change that is excluded
 * from the equality check and asserted by a dedicated test instead.
 */

export interface JustifiedDifference {
  id: string;
  phase: number;
  justification: string;
  /** Test that asserts the new behaviour. */
  assertedBy: string;
}

export const JUSTIFIED_DIFFERENCES: JustifiedDifference[] = [
  {
    id: "tool-annotations",
    phase: 1,
    justification:
      "S4: every tool now carries MCP annotations (readOnlyHint, destructiveHint, idempotentHint, openWorldHint). Additive.",
    assertedBy:
      "tests/characterization/catalogue.test.ts (annotations snapshot), tests/security/tool-guardrails.test.ts",
  },
  {
    id: "error-code-prefix",
    phase: 1,
    justification:
      "Error model (ADR 0007): error texts start with a stable [CODE]; argument-validation errors no longer claim to be 'Unexpected error'.",
    assertedBy: "tests/core/errors.test.ts",
  },
  {
    id: "correlation-header",
    phase: 4,
    justification:
      "O1: every SAP request carries X-Correlation-ID (<session reference>.<JSON-RPC request id>) so SAP logs can be joined with the server's logs. Additive header.",
    assertedBy: "tests/observability/telemetry.test.ts",
  },
  {
    id: "prompt-oc-troubleshoot-instance",
    phase: 1,
    justification:
      "N1: the prompt declared a numeric argument although MCP prompt arguments are strings; it failed with -32602 for every client and now renders.",
    assertedBy: "tests/regression/review-findings.test.ts (N1)",
  },
  {
    id: "event-mesh-consume-default",
    phase: 5,
    justification:
      "Owner decision for 2.0.0 (ADR 0003): sap_em_consume_message no longer acknowledges, and so removes, a message by default.",
    assertedBy: "tests/characterization/catalogue.test.ts, tests/security/tool-guardrails.test.ts",
  },
  {
    id: "event-mesh-qos-header",
    phase: 5,
    justification:
      "The REST messaging API requires x-qos for publishing and consuming; it was never sent. Additive header.",
    assertedBy: "tests/domains/EventMesh.test.ts",
  },
  {
    id: "event-mesh-acknowledge-tool",
    phase: 6,
    justification:
      "2.1.0: sap_em_acknowledge_message acknowledges, and so removes, a message consumed earlier by its ID, which the consume default of 2.0.0 left no way to do. Additive tool.",
    assertedBy: "tests/domains/EventMesh.test.ts, tests/security/tool-guardrails.test.ts",
  },
  {
    id: "trace-header",
    phase: 7,
    justification:
      "Every SAP request carries a W3C traceparent, also without a tracing SDK, so a call can be followed from the client through the server's logs to SAP. Additive header.",
    assertedBy: "tests/observability/request-log.test.ts",
  },
  {
    id: "payload-access-default",
    phase: 7,
    justification:
      "Owner decision (ADR 0013): calls that return message bodies, attachments and stored payloads are off unless MCP_ALLOW_PAYLOAD_ACCESS=true. The characterization environment turns it on, so the Phase 0 records still compare; the default is asserted separately.",
    assertedBy: "tests/security/payload-access.test.ts",
  },
  {
    id: "tool-visibility",
    phase: 7,
    justification:
      "Owner decision (ADR 0013): a caller is offered only the tools and actions it may use. The characterization environment has the full profile and no scopes, so its tool list is unchanged; restricted lists are asserted separately.",
    assertedBy: "tests/security/tool-visibility.test.ts",
  },
  {
    id: "diagnostic-tools",
    phase: 7,
    justification:
      "Five read-only diagnostic tools for Cloud Integration return short, structured results instead of raw OData. Additive tools.",
    assertedBy: "tests/domains/CloudIntegrationDiagnostics.test.ts",
  },
  {
    id: "json-schema-dialect",
    phase: 8,
    justification:
      "MCP SDK 2 (ADR 0012): input schemas name JSON Schema 2020-12 in `$schema`, the dialect MCP specifies, instead of draft-07. Every keyword and value of the schemas is unchanged.",
    assertedBy: "tests/characterization/catalogue.test.ts, tests/core/schema.test.ts",
  },
  {
    id: "tool-execution-field",
    phase: 8,
    justification:
      'MCP SDK 2 (ADR 0012): tools/list entries no longer carry `execution: { taskSupport: "forbidden" }`, which SDK 1 added to every tool. Its absence means the same: no tool supports task-augmented calls.',
    assertedBy: "tests/characterization/catalogue.test.ts",
  },
  {
    id: "unknown-tool-protocol-error",
    phase: 8,
    justification:
      "MCP SDK 2 (ADR 0012): a call to a tool the server does not offer is answered with the JSON-RPC error -32602, as the MCP specification asks, instead of an error result. No Phase 0 record calls such a tool.",
    assertedBy: "tests/security/tool-visibility.test.ts, tests/security/tool-guardrails.test.ts",
  },
  {
    id: "published-designtime-list",
    phase: 9,
    justification:
      "ADR 0015: SAP lists design-time artifacts per package only. The list action names the missing packageId, the entity query answers NOT_AVAILABLE; both sent GET /IntegrationDesigntimeArtifacts.",
    assertedBy: "tests/regression/published-requests.test.ts",
  },
  {
    id: "published-entity-keys",
    phase: 9,
    justification:
      "ADR 0015: sap_cpi_get_entity refuses a plain ID where SAP combines several keys and names them, takes a keystore alias as text, and answers NOT_AVAILABLE for a single partner.",
    assertedBy: "tests/regression/published-requests.test.ts, tests/conformance/published-requests.test.ts",
  },
  {
    id: "published-runtime-error",
    phase: 9,
    justification: "ADR 0015: SAP offers the deployment error at …/ErrorInformation/$value only, as JSON text.",
    assertedBy: "tests/regression/published-requests.test.ts",
  },
  {
    id: "published-data-stores",
    phase: 9,
    justification:
      "ADR 0015: entries and variables are addressed with all of SAP's keys, and their lists are filtered by the server because SAP supports no query options for them.",
    assertedBy: "tests/regression/published-requests.test.ts, tests/security/odata-encoding.test.ts",
  },
  {
    id: "published-keystore",
    phase: 9,
    justification:
      "ADR 0015: SAP requires keystoreName on every read of keystore entries, and the alias in hex. Neither was sent.",
    assertedBy: "tests/regression/published-requests.test.ts",
  },
  {
    id: "published-partner-directory",
    phase: 9,
    justification:
      "ADR 0015: string and binary parameters instead of /Parameters, SAP's keys for users and alternative partners, and partners picked from SAP's list, which has no filter and no read of one partner.",
    assertedBy: "tests/regression/published-requests.test.ts",
  },
  {
    id: "published-apim-lists",
    phase: 9,
    justification:
      "ADR 0015: endpoints, policies, proxies and products are read with $expand on their parent, because SAP publishes no request for the list. Same result shape.",
    assertedBy: "tests/regression/published-requests.test.ts, tests/domains/APIManagement.test.ts",
  },
  {
    id: "published-apim-publish",
    phase: 9,
    justification:
      "ADR 0015: SAP publishes the update of an API product only as a request inside a batch. The PUT that was sent is published nowhere.",
    assertedBy: "tests/regression/published-requests.test.ts, tests/domains/APIManagement.test.ts",
  },
  {
    id: "published-apim-key-map",
    phase: 9,
    justification: "ADR 0015: a key-value pair is created at /KeyMapEntryValues, not below its map.",
    assertedBy: "tests/regression/published-requests.test.ts, tests/domains/APIManagement.test.ts",
  },
  {
    id: "published-apim-analytics",
    phase: 9,
    justification: "ADR 0015: the analytics service has another root and addresses its results by time zone.",
    assertedBy: "tests/regression/published-requests.test.ts",
  },
  {
    id: "not-available-apim",
    phase: 9,
    justification:
      "ADR 0015: SAP publishes no request for subscriptions, rate plans and the certificates of a store, so these calls answer NOT_AVAILABLE.",
    assertedBy: "tests/regression/published-requests.test.ts",
  },
  {
    id: "published-formula-instance",
    phase: 9,
    justification:
      "ADR 0015: SAP addresses a formula instance through its formula, so set_active and delete_instance need formulaId.",
    assertedBy: "tests/regression/published-requests.test.ts",
  },
  {
    id: "published-usage-range",
    phase: 9,
    justification: "ADR 0015: SAP requires from and to for the activity, statuses and times reports.",
    assertedBy: "tests/regression/published-requests.test.ts",
  },
  {
    id: "published-edge-partner-directory",
    phase: 9,
    justification:
      "ADR 0015: the partner directory of an edge runtime is read at /local/api/v1. Changes are published through SAP's cloud access only and answer NOT_AVAILABLE at the edge host.",
    assertedBy: "tests/domains/EdgeIntegrationCell.test.ts, tests/regression/published-requests.test.ts",
  },
  {
    id: "published-assessment-navigation",
    phase: 9,
    justification:
      "ADR 0015: sap_ia_get_entity follows only navigation properties that SAP publishes. The generated value navigationProperty-1 is none.",
    assertedBy: "tests/regression/published-requests.test.ts, tests/conformance/service-roots.test.ts",
  },
  {
    id: "csrf-on-demand",
    phase: 9,
    justification:
      "ADR 0015: SAP's definitions of Integration Assessment mention no CSRF token, so a write carries one only after SAP has asked for it.",
    assertedBy: "tests/resilience/csrf-state.test.ts",
  },
  {
    id: "message-log-filters",
    phase: 10,
    justification:
      "sap_cpi_get_message_processing_logs lists a time window (from, to) and messages in SAP's four remaining statuses. Both are optional; calls without them are unchanged.",
    assertedBy: "tests/domains/MessageDiagnostics.test.ts",
  },
  {
    id: "message-error-text",
    phase: 10,
    justification:
      "sap_cpi_get_message_processing_logs with detail error_info returned SAP's metadata without the error. It reads the text as well and adds it as errorText.",
    assertedBy: "tests/domains/MessageDiagnostics.test.ts",
  },
  {
    id: "message-content",
    phase: 10,
    justification:
      "sap_em_consume_message took the entries out of a message body that looks like an OData envelope, and cut them. It returns the body whole.",
    assertedBy: "tests/domains/EventMesh.test.ts",
  },
  {
    id: "troubleshoot-prompt",
    phase: 10,
    justification:
      "cpi-troubleshoot-failed-messages knew only the raw log tool. It starts from the diagnostic tools now.",
    assertedBy: "tests/domains/MessageDiagnostics.test.ts",
  },
  {
    id: "edge-queue-selection",
    phase: 11,
    justification:
      "ADR 0018: a move or a retry of JMS messages dropped its filters and reached the whole queue. SAP takes message IDs or filters, so a call with both is refused. One for the whole queue has to say so with the new argument allMessages. The filters by message type, application ID and time, which SAP has as well, were missing.",
    assertedBy: "tests/domains/EdgeIntegrationCell.test.ts",
  },
  {
    id: "cloud-integration-queues",
    phase: 11,
    justification:
      "sap_cpi_manage_messaging_queues brings the JMS queues of Cloud Integration, which only the Edge tool had. Additive tool.",
    assertedBy: "tests/domains/MessagingQueues.test.ts",
  },
  {
    id: "recent-changes",
    phase: 11,
    justification: "sap_cpi_list_recent_changes shows what was last changed on the tenant. Additive, read-only tool.",
    assertedBy: "tests/domains/RecentChanges.test.ts",
  },
  {
    id: "flow-description",
    phase: 11,
    justification:
      "sap_cpi_describe_integration_flow shows what a flow is made of and a hash of its content (ADR 0019). Additive, read-only tool.",
    assertedBy: "tests/domains/FlowDescription.test.ts",
  },
  {
    id: "message-list",
    phase: 13,
    justification:
      "ADR 0026: sap_cpi_list_ended_messages lists the headers of all messages of a time span for a program that keeps them. Additive, read-only tool, off by default.",
    assertedBy: "tests/domains/EndedMessages.test.ts",
  },
  {
    id: "deployment-status",
    phase: 12,
    justification:
      "sap_cpi_manage_designtime_artifact reads how a deployment went: the action deploy_status with the task ID that deploy returns. Additive.",
    assertedBy: "tests/domains/CloudIntegration.test.ts",
  },
  {
    id: "change-plan",
    phase: 12,
    justification:
      "ADR 0021: the tool sap_plan_change shows what a call that changes something would do, and only reads. Additive.",
    assertedBy: "tests/core/change-plan.test.ts",
  },
  {
    id: "binary-parameters",
    phase: 12,
    justification:
      "SAP takes the value of a binary parameter in base64 only. The description says so, and any other text is refused before it is sent, so that nobody approves words in the place of a file.",
    assertedBy: "tests/core/change-plan.test.ts",
  },
  {
    id: "updates-as-named",
    phase: 12,
    justification:
      "An update sends what the caller names and nothing that the tool makes up. A formula gets another name with SAP's PATCH, because PUT replaces all of it, and with new steps or triggers as a whole. The descriptions say so. Defaults that only a new object gets aren't published any more, because a client that fills in a form with them would send them with every update.",
    assertedBy: "tests/regression/updates.test.ts",
  },
  {
    id: "entry-limits",
    phase: 12,
    justification:
      "Lists, and objects whose values are checked, have a limit, because every entry is looked at. No real call comes near it. The input schemas name it.",
    assertedBy: "tests/core/schema.test.ts",
  },
  {
    id: "artifact-content",
    phase: 13,
    justification:
      "ADR 0022: sap_cpi_read_artifact_content shows the files of a saved artifact. Offered only with MCP_ALLOW_CONTENT_READS=true, which the characterization environment sets. Additive, read-only tool.",
    assertedBy: "tests/domains/ArtifactContent.test.ts",
  },
  {
    id: "published-options",
    phase: 14,
    justification:
      "ADR 0015: a tenant answered 501 to query options that SAP's definition doesn't offer for the operation, $expand=RunSteps for the runs of a message and $select for the packages. Neither is sent any more. The runs come without their steps, for which SAP publishes no request, and the descriptions say so.",
    assertedBy: "tests/regression/tenant-findings.test.ts, tests/conformance/published-requests.test.ts",
  },
  {
    id: "artifact-checks",
    phase: 15,
    justification:
      "ADR 0024: sap_cpi_check_artifact runs SAP's checks of a saved artifact, which change nothing in it. Additive, read-only tool.",
    assertedBy: "tests/domains/CheckArtifact.test.ts",
  },
  {
    id: "deployment-record",
    phase: 15,
    justification:
      "ADR 0024: a deployment reads the version and its content hash right before it starts and its latest guideline check afterwards, and names them in a second text. SAP's answer stays the first one. For its fields the tool declares an output schema. Whoever names the hash of the content that was read deploys that or nothing.",
    assertedBy: "tests/domains/Deployment.test.ts",
  },
  {
    id: "export-json-only",
    phase: 16,
    justification:
      "ADR 0008: while secrets are masked, sap_export_get returns data as JSON only, because they can't be masked in another form. Files, payloads and texts that hold no secret are returned as before. The description of the format says so.",
    assertedBy: "tests/security/export-content.test.ts",
  },
];

/** Tools added after Phase 0: left out of the golden comparison and asserted by their own tests. */
export const ADDED_TOOLS: Readonly<Record<string, string>> = {
  sap_em_acknowledge_message: "event-mesh-acknowledge-tool",
  sap_cpi_find_messages_by_business_key: "diagnostic-tools",
  sap_cpi_summarize_failures: "diagnostic-tools",
  sap_cpi_get_process_health: "diagnostic-tools",
  sap_cpi_check_expiring_security_material: "diagnostic-tools",
  sap_cpi_get_inbound_access_log: "diagnostic-tools",
  sap_cpi_manage_messaging_queues: "cloud-integration-queues",
  sap_cpi_list_recent_changes: "recent-changes",
  sap_cpi_describe_integration_flow: "flow-description",
  sap_cpi_list_ended_messages: "message-list",
  sap_plan_change: "change-plan",
  sap_cpi_read_artifact_content: "artifact-content",
  sap_cpi_check_artifact: "artifact-checks",
};

/** Tools of Phase 0 that have declared an output schema since then. */
export const ADDED_OUTPUT_SCHEMAS: Readonly<Record<string, string>> = {
  sap_cpi_manage_designtime_artifact: "deployment-record",
};

/** Optional parameters added after Phase 0, by tool: left out of schemas and generated arguments. */
export const ADDED_PARAMETERS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  sap_cpi_manage_data_store: { type: "published-data-stores" },
  sap_cpi_manage_partner_directory: {
    parameterType: "published-partner-directory",
    agency: "published-partner-directory",
    scheme: "published-partner-directory",
  },
  sap_apim_get_analytics: { timeZone: "published-apim-analytics" },
  sap_cpi_get_message_processing_logs: { from: "message-log-filters", to: "message-log-filters" },
  sap_cpi_manage_designtime_artifact: { taskId: "deployment-status", expectedContentHash: "deployment-record" },
  sap_eic_manage_messaging_queues: {
    allMessages: "edge-queue-selection",
    messageType: "edge-queue-selection",
    applicationId: "edge-queue-selection",
    createdAfter: "edge-queue-selection",
    createdBefore: "edge-queue-selection",
  },
};

/** Values appended to the enum of a parameter since Phase 0. Every other part of the parameter still counts. */
export const EXTENDED_ENUMS: Readonly<
  Record<string, Readonly<Record<string, { difference: string; values: readonly string[] }>>>
> = {
  sap_cpi_get_message_processing_logs: {
    status: { difference: "message-log-filters", values: ["RETRY", "CANCELLED", "DISCARDED", "ABANDONED"] },
  },
  sap_cpi_manage_designtime_artifact: {
    action: { difference: "deployment-status", values: ["deploy_status"] },
  },
};

/** Tools described in other words since Phase 0. Only the description is left out of the comparison. */
export const REWORDED_TOOLS: Readonly<Record<string, string>> = {
  sap_cpi_get_message_processing_logs: "published-options",
};

/** Parameters described in other words since Phase 0. Only the description is left out of the comparison. */
export const REWORDED_PARAMETERS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  sap_cpi_get_entity: { id: "published-entity-keys" },
  sap_cpi_get_message_processing_logs: { detail: "published-options" },
  sap_cpi_manage_designtime_artifact: { packageId: "published-designtime-list" },
  sap_cpi_manage_data_store: {
    dataStoreName: "published-data-stores",
    integrationFlow: "published-data-stores",
    entryId: "published-data-stores",
  },
  sap_cpi_manage_partner_directory: { pid: "published-partner-directory", id: "published-partner-directory" },
  sap_apim_manage_certificate_store: { storeName: "not-available-apim" },
  sap_oc_get_usage_analytics: { from: "published-usage-range", to: "published-usage-range" },
  sap_eic_manage_partner_directory: {
    hexagency: "published-edge-partner-directory",
    hexscheme: "published-edge-partner-directory",
    hexid: "published-edge-partner-directory",
    value: "binary-parameters",
  },
  sap_eic_manage_data_stores: { type: "published-data-stores" },
  sap_em_manage_queue: { action: "updates-as-named" },
  sap_apim_manage_provider: {
    port: "updates-as-named",
    authType: "updates-as-named",
    useSSL: "updates-as-named",
  },
  sap_apim_manage_product: { quotaCount: "updates-as-named" },
  sap_oc_manage_formula: {
    active: "updates-as-named",
    steps: "updates-as-named",
    triggers: "updates-as-named",
  },
  sap_oc_manage_vdr: { targetVdrName: "updates-as-named" },
  sap_eic_manage_job: { action: "updates-as-named" },
  sap_export_get: { format: "export-json-only" },
};

/** Optional parameters whose `default` isn't published any more: only some actions have one. */
export const DROPPED_DEFAULTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  sap_apim_manage_provider: {
    port: "updates-as-named",
    authType: "updates-as-named",
    useSSL: "updates-as-named",
  },
};

/** Parameters whose number of entries got a limit since Phase 0. */
export const ADDED_LIMITS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  sap_ia_manage_request: { sourceApplicationInstanceIds: "entry-limits", targetApplicationInstanceIds: "entry-limits" },
  sap_oc_manage_instance: { tags: "entry-limits" },
  sap_oc_manage_vdr: { fields: "entry-limits" },
  sap_oc_manage_formula: { steps: "entry-limits", triggers: "entry-limits" },
  sap_eic_manage_job: { parameters: "entry-limits" },
  sap_eic_manage_messaging_queues: { messageIds: "entry-limits" },
  sap_export_get: { query: "entry-limits" },
};

/** A published parameter without the limit that it got since Phase 0. */
export function withoutLimit(tool: string, name: string, parameter: Record<string, unknown> = {}) {
  const { maxItems: _items, maxProperties: _properties, ...rest } = parameter;
  return ADDED_LIMITS[tool]?.[name] ? rest : parameter;
}

/**
 * Records (tool cases, resource URIs, prompt names) that intentionally differ from Phase 0. `*` stands
 * for any text; a record that matches and doesn't differ is reported, so a pattern can't hide one.
 */
export const EXPECTED_RECORD_CHANGES: Readonly<Record<string, string>> = {
  "oc-troubleshoot-instance": "prompt-oc-troubleshoot-instance",
  "sap_em_consume_message[]#required": "event-mesh-consume-default",
  "sap_em_consume_message[]#full": "message-content",
  "sap_cpi_query_entities[entity=IntegrationDesigntimeArtifacts]#*": "published-designtime-list",
  "sap_cpi_manage_designtime_artifact[action=list]#required": "published-designtime-list",
  "sap_cpi_manage_designtime_artifact[action=deploy]#full": "deployment-record",
  "sap_cpi_query_entities[entity=KeystoreEntries]#*": "published-keystore",
  "sap_cpi_manage_security_material[category=keystore,action=list]#*": "published-keystore",
  "sap_cpi_manage_security_material[category=keystore,action=get]#full": "published-keystore",
  "sap_cpi_get_entity[entity=KeystoreEntries]#*": "published-entity-keys",
  "sap_cpi_get_entity[entity=IntegrationDesigntimeArtifacts]#*": "published-entity-keys",
  "sap_cpi_get_entity[entity=DataStores]#*": "published-entity-keys",
  "sap_cpi_get_entity[entity=DataStoreEntries]#*": "published-entity-keys",
  "sap_cpi_get_entity[entity=Variables]#*": "published-entity-keys",
  "sap_cpi_get_entity[entity=Partners]#*": "published-entity-keys",
  "sap_cpi_get_entity[entity=AlternativePartners]#*": "published-entity-keys",
  "sap_cpi_manage_runtime_artifact[action=get_error_info]#full": "published-runtime-error",
  "sap_cpi_query_entities[entity=DataStores]#full": "published-data-stores",
  "sap_cpi_query_entities[entity=DataStoreEntries]#full": "published-data-stores",
  "sap_cpi_query_entities[entity=Variables]#full": "published-data-stores",
  "sap_cpi_manage_data_store[storeType=data_store,action=list_entries]#full": "published-data-stores",
  "sap_cpi_manage_data_store[storeType=variable,action=list_*]#full": "published-data-stores",
  "sap_cpi_manage_data_store[storeType=*,action=get_entry]#*": "published-data-stores",
  "sap_cpi_manage_data_store[storeType=*,action=delete_entry]#*": "published-data-stores",
  "sap_cpi_manage_partner_directory[category=partners,action=*]#full": "published-partner-directory",
  "sap_cpi_manage_partner_directory[category=parameters,action=*]#*": "published-partner-directory",
  "sap_cpi_manage_partner_directory[category=authorized_users,action=get]#*": "published-partner-directory",
  "sap_cpi_get_message_processing_logs[detail=error_info]#full": "message-error-text",
  "sap_cpi_get_message_processing_logs[detail=runs]#full": "published-options",
  "sap://cpi/packages": "published-options",
  "cpi-troubleshoot-failed-messages": "troubleshoot-prompt",
  "sap_cpi_manage_partner_directory[category=alternative_partners,action=get]#*": "published-partner-directory",
  "sap_apim_query_entities[entity=Subscriptions]#*": "not-available-apim",
  "sap_apim_query_entities[entity=RatePlans]#*": "not-available-apim",
  "sap_apim_manage_certificate_store[action=list_certificates,*]#*": "not-available-apim",
  "sap_apim_manage_proxy[action=list_*]#*": "published-apim-lists",
  "sap_apim_manage_product[action=list_proxies]#*": "published-apim-lists",
  "sap_apim_manage_application[action=list_products]#*": "published-apim-lists",
  "sap_apim_manage_product[action=publish]#*": "published-apim-publish",
  "sap_apim_manage_key_value_map[action=create_entry]#full": "published-apim-key-map",
  "sap_apim_get_analytics[metric=*]#*": "published-apim-analytics",
  "sap_oc_manage_formula[action=update]#full": "updates-as-named",
  "sap_oc_manage_formula[action=set_active]#*": "published-formula-instance",
  "sap_oc_manage_formula[action=delete_instance]#*": "published-formula-instance",
  "sap_oc_get_usage_analytics[category=activity]#required": "published-usage-range",
  "sap_oc_get_usage_analytics[category=statuses]#required": "published-usage-range",
  "sap_oc_get_usage_analytics[category=times]#required": "published-usage-range",
  "sap_ia_get_entity[entity=*]#full": "published-assessment-navigation",
  "sap_eic_manage_messaging_queues[action=move_messages]#full": "edge-queue-selection",
  "sap_eic_manage_messaging_queues[action=retry_messages]#full": "edge-queue-selection",
  "sap_eic_query_entities[entity=*Partners]#*": "published-edge-partner-directory",
  "sap_eic_query_entities[entity=AuthorizedUsers]#*": "published-edge-partner-directory",
  "sap_eic_query_entities[entity=*Parameters]#*": "published-edge-partner-directory",
  "sap_eic_manage_partner_directory[action=list_*]#*": "published-edge-partner-directory",
  "sap_eic_manage_partner_directory[action=get_*]#full": "published-edge-partner-directory",
  "sap_eic_manage_partner_directory[action=create_*]#*": "published-edge-partner-directory",
  "sap_eic_manage_partner_directory[action=update_*]#*": "published-edge-partner-directory",
  "sap_eic_manage_partner_directory[action=delete_*]#*": "published-edge-partner-directory",
};

function patternFor(recordId: string): string | undefined {
  return Object.keys(EXPECTED_RECORD_CHANGES).find((pattern) => {
    const parts = pattern.split("*").map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&"));
    return new RegExp(`^${parts.join(".*")}$`).test(recordId);
  });
}

/** The `$schema` value of every published input schema ("json-schema-dialect"). */
export const PUBLISHED_DIALECT = "https://json-schema.org/draft/2020-12/schema";

/** An input schema without its dialect declaration ("json-schema-dialect"). */
export function withoutDialect(schema: unknown): Record<string, unknown> {
  const rest = { ...(schema as Record<string, unknown>) };
  delete rest["$schema"];
  return rest;
}

/**
 * tools/list entry without the fields added or dropped after Phase 0 ("tool-annotations",
 * "tool-execution-field"), without the dialect declaration ("json-schema-dialect"), without the
 * parameter changed by "event-mesh-consume-default", without ADDED_PARAMETERS, the values of
 * EXTENDED_ENUMS, the descriptions of REWORDED_TOOLS and REWORDED_PARAMETERS, the values of DROPPED_DEFAULTS, the
 * ADDED_LIMITS and the ADDED_OUTPUT_SCHEMAS.
 */
export function normalizeTool(tool: Record<string, unknown>): Record<string, unknown> {
  const rest = structuredClone(tool);
  delete rest["annotations"];
  delete rest["execution"];
  const name = String(rest["name"]);
  if (name in REWORDED_TOOLS) delete rest["description"];
  if (name in ADDED_OUTPUT_SCHEMAS) delete rest["outputSchema"];
  rest["inputSchema"] = comparableSchema(name, rest["inputSchema"]);
  if (name === "sap_em_consume_message") {
    const schema = rest["inputSchema"] as { properties: Record<string, unknown> };
    delete schema.properties["autoAcknowledge"];
  }
  return rest;
}

/** An input schema without the declared additions and rewordings; everything else still counts. */
export function comparableSchema(tool: string, inputSchema: unknown): Record<string, unknown> {
  const schema = structuredClone(withoutDialect(inputSchema)) as {
    properties?: Record<string, Record<string, unknown>>;
  };
  for (const name of Object.keys(ADDED_PARAMETERS[tool] ?? {})) delete schema.properties?.[name];
  for (const name of Object.keys(REWORDED_PARAMETERS[tool] ?? {})) delete schema.properties?.[name]?.["description"];
  for (const name of Object.keys(DROPPED_DEFAULTS[tool] ?? {})) delete schema.properties?.[name]?.["default"];
  for (const name of Object.keys(ADDED_LIMITS[tool] ?? {})) {
    if (schema.properties?.[name]) schema.properties[name] = withoutLimit(tool, name, schema.properties[name]);
  }
  for (const [name, { values }] of Object.entries(EXTENDED_ENUMS[tool] ?? {})) {
    const parameter = schema.properties?.[name];
    if (parameter) parameter["enum"] = (parameter["enum"] as string[]).filter((value) => !values.includes(value));
  }
  return schema;
}

/**
 * Outbound header names without the "correlation-header", "event-mesh-qos-header" and "trace-header"
 * additions, and without the token that "csrf-on-demand" no longer sends to Integration Assessment.
 */
function normalizeHeaderNames(names: string[], url: string): string[] {
  const ignored = ["x-correlation-id", "x-qos", "traceparent"];
  if (new URL(url).pathname.startsWith("/intas/")) ignored.push("x-csrf-token", "cookie");
  return names.filter((n) => !ignored.includes(n));
}

/** Result text with the "error-code-prefix" difference removed; applied to golden and current text alike. */
function normalizeResultText(text: string): string {
  return text.replace(/^\[[A-Z_]+\] /, "").replace(/^Unexpected error: /, "");
}

export interface CaseRecord {
  id: string;
  args?: Record<string, unknown>;
  requests: Array<{ method: string; url: string; headers: string[] }>;
  isError?: boolean;
  text?: string;
  protocolError?: string;
}

/** Applies the normalizations to one recorded case (used for golden and current records). */
function normalizeRecord(record: CaseRecord): CaseRecord {
  return {
    ...record,
    requests: record.requests.map((r) => ({ ...r, headers: normalizeHeaderNames(r.headers, r.url) })),
    ...(record.text !== undefined ? { text: normalizeResultText(record.text) } : {}),
  };
}

export interface GoldenComparison {
  /** Records that differ without being expected to. */
  mismatches: string[];
  /** Records that differ as expected. */
  changed: string[];
  /** Records that are expected to differ and don't. */
  unchanged: string[];
  /** The entries of EXPECTED_RECORD_CHANGES that matched a record. */
  used: string[];
}

/**
 * Compares current records with the Phase 0 golden: same ids in the same order,
 * equal after normalization, except the listed expected changes.
 */
export function compareWithGolden(current: CaseRecord[], golden: CaseRecord[]): GoldenComparison {
  const mismatches: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
  const used = new Set<string>();
  if (current.length !== golden.length) mismatches.push(`record count ${current.length} != golden ${golden.length}`);
  golden.forEach((g, i) => {
    const c = current[i];
    if (!c || c.id !== g.id) {
      mismatches.push(`record ${i}: id ${c?.id} != golden ${g.id}`);
      return;
    }
    const equal = JSON.stringify(normalizeRecord(c)) === JSON.stringify(normalizeRecord(g));
    const pattern = patternFor(g.id);
    if (pattern) used.add(pattern);
    if (pattern) (equal ? unchanged : changed).push(g.id);
    else if (!equal) mismatches.push(g.id);
  });
  return { mismatches, changed, unchanged, used: [...used] };
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
