/**
 * tests/conformance/cases.ts
 *
 * Calls that the generated cases don't cover: keys SAP combines, and requests that depend on what
 * SAP answered before. `answer` stands in for SAP; without it the harness answers with an empty list.
 */

import type { StubResponder } from "../characterization/harness.js";
import { ended, runs, sapMessageLog } from "../support/sap-message-log.js";
import { zipOf } from "../support/zip.js";
import { contentHash } from "../../src/core/content-hash.js";
import { CPI_ENTITY_KEYS } from "../../src/domains/CloudIntegration/shared.js";
import { IA_NAVIGATION } from "../../src/domains/IntegrationAssessment/shared.js";

export interface ConformanceCase {
  readonly id: string;
  readonly tool: string;
  readonly args: Record<string, unknown>;
  readonly answer?: StubResponder;
}

const list = (...results: unknown[]) => Response.json({ d: { results, __count: String(results.length) } });
const entity = (d: unknown) => Response.json({ d });
const text = (body: string) => new Response(body, { headers: { "content-type": "text/plain" } });

const FAILED_MESSAGE = {
  MessageGuid: "AGabc",
  CorrelationId: "AGcorr",
  Status: "FAILED",
  IntegrationFlowName: "acme_orders",
  LogEnd: "/Date(1767225600000)/",
};

/** A tenant with one failed message and a deployment in error. */
const failingTenant: StubResponder = ({ url }) => {
  if (url.pathname.endsWith("/$count")) return text("1");
  if (url.pathname.endsWith("/ErrorInformation/$value")) return text("HTTP operation failed with statusCode: 500");
  if (url.pathname.endsWith("/MessageProcessingLogs")) return list(FAILED_MESSAGE);
  if (/IntegrationRuntimeArtifacts\(/.test(decodeURIComponent(url.pathname))) {
    return entity({ Status: "ERROR", Version: "1.0.5" });
  }
  return undefined;
};

/** A flow with more messages than one list holds, so that SAP is asked for each status. */
const busyFlow = {
  args: { integrationFlowId: "acme_orders", from: "2025-12-31T00:00:00Z", to: "2026-01-01T00:00:00Z" },
  answer: sapMessageLog({
    runs: [
      ...runs(300),
      ...runs(1, { status: "FAILED", hoursAgo: 20, error: "Refused" }),
      ...runs(1, { status: "CANCELLED" }),
    ],
  }),
};

/** One that has been failing since a while, with messages that hang: more of both than the lists hold. */
const downFlow = sapMessageLog({
  runs: [
    ...runs(300, { hoursAgo: 20 }),
    ...runs(150, { status: "FAILED", error: "Refused" }),
    ...runs(150, { status: "RETRY", ranMs: null }),
    ...runs(30, { status: "PROCESSING", hoursAgo: 5, ranMs: null }),
  ],
});

const asFile = ({ path, content }: { path: string; content: string }) => ({ path, content: Buffer.from(content) });

/** Three messages with an error that ended in the same second, for pages of two. */
const sameSecond = {
  args: { from: "2025-12-31T00:00:00Z", to: "2026-01-01T00:00:00Z", top: 2, headerNames: ["order"], errorTexts: 2 },
  answer: sapMessageLog({
    runs: [500, 600, 700].map((ms) =>
      ended(3_600_000 - ms, { status: "FAILED", error: "Refused", headers: { order: "4711" } }),
    ),
  }),
};

/** A flow that two interfaces share, with a business key in a custom header, and its messages in another flow. */
const sharedFlow = sapMessageLog({
  runs: ["ORDERS", "INVOICES"].flatMap((name) => [
    ...runs(150, { sender: "acme_shop", headers: { interface: name, order: "4711" }, correlationId: name }, name),
    ...runs(1, { status: "FAILED", headers: { interface: name }, correlationId: name, flow: "acme_erp" }, `${name}-`),
  ]),
});
const byHeader = { sender: "acme_shop", customHeader: { name: "interface", value: "ORDERS" } };

const FLOW_ARCHIVE = zipOf([{ path: "META-INF/MANIFEST.MF", content: "Bundle-Version: 1.0.7" }]);

/** The predicate a caller writes for an entity, with hex digits where SAP asks for them. */
const predicate = (keys: readonly string[]) =>
  keys.map((name) => `${name}='${name.startsWith("Hex") ? "41636D65" : "acme"}'`).join(",");

const call = (tool: string, args: Record<string, unknown>, answer?: StubResponder): ConformanceCase => ({
  id: `${tool} ${JSON.stringify(args)}`,
  tool,
  args,
  answer,
});

const FLOW_FILES = [
  { path: "META-INF/MANIFEST.MF", content: "Bundle-Version: 1.0.7" },
  { path: "src/main/resources/script/check.groovy", content: "def x = 0" },
  { path: "src/main/resources/wsdl/order.xsd", content: "<schema/>" },
];

let artifacts = 0;
/**
 * A change of an artifact in the one package that may be changed. Each has an artifact of its own: this SAP shows none
 * of the changes, and until it does, the server makes no other one in the same artifact.
 */
const changing = (args: Record<string, unknown>): ConformanceCase =>
  call(
    "sap_cpi_change_artifact_content",
    {
      artifactId: `acme_orders_${++artifacts}`,
      ...(args["action"] !== "create" && { expectedContentHash: contentHash(FLOW_FILES.map(asFile)) }),
      ...args,
    },
    ({ url, method }) => {
      const path = decodeURIComponent(url.pathname);
      if (method !== "GET") return entity({});
      if (path.endsWith("/$value")) return new Response(Uint8Array.from(zipOf(FLOW_FILES)));
      if (path.endsWith("/Configurations")) return list({ ParameterKey: "Order Limit", ParameterValue: "10" });
      if (args["action"] === "create") return Response.json({ error: { message: "Not found" } }, { status: 404 });
      return entity({ Id: "acme_orders", PackageId: "acme", Version: "1.0.7" });
    },
  );

/** What a deployment needs so that it may change content: it must not deploy without approvals (ADR 0023). */
export const CONTENT_CHANGES_ENV = {
  MCP_ALLOW_CONTENT_WRITES: "true",
  MCP_WRITE_PACKAGES: "acme",
  MCP_LANDSCAPE: "dev",
  MCP_ALLOWED_TOOLS: "sap_cpi_change_artifact_content,sap_plan_change",
};

export const CONTENT_CHANGES: readonly ConformanceCase[] = [
  ...["integration_flow", "script_collection"].flatMap((artifactType) =>
    [
      { action: "create", packageId: "acme" },
      { action: "add_resource", fileName: "enrich.groovy", content: "def x = 1" },
      { action: "replace_resource", path: "src/main/resources/script/check.groovy", content: "def x = 1" },
      { action: "delete_resource", path: "src/main/resources/script/check.groovy" },
      { action: "save_version", newVersion: "1.0.8" },
    ].map((args) => changing({ ...args, artifactType })),
  ),
  // A schema that belongs to a WSDL file has a parameter more.
  changing({
    action: "delete_resource",
    artifactType: "integration_flow",
    path: "src/main/resources/wsdl/order.xsd",
  }),
  changing({ action: "set_parameter", artifactType: "integration_flow", parameter: "Order Limit", value: "20" }),
];

export const EXTRA_CASES: readonly ConformanceCase[] = [
  // Every entity with the keys SAP names for it.
  ...Object.entries(CPI_ENTITY_KEYS)
    .filter(([, keys]) => keys.length > 0)
    .map(([name, keys]) => call("sap_cpi_get_entity", { entity: name, id: predicate(keys) })),
  call("sap_cpi_get_entity", { entity: "KeystoreEntries", id: "acme_backend" }),
  ...Object.entries(IA_NAVIGATION).flatMap(([name, properties]) =>
    (properties ?? []).map((navigationProperty) =>
      call("sap_ia_get_entity", { entity: name, id: "1001", navigationProperty }),
    ),
  ),

  // Entities without query options, read page by page.
  call("sap_cpi_query_entities", { entity: "DataStores", top: 5, skip: 5 }),
  call("sap_cpi_query_entities", { entity: "DataStoreEntries", skiptoken: "1000" }),
  call("sap_cpi_query_entities", { entity: "Variables" }),
  call("sap_cpi_manage_partner_directory", {
    category: "parameters",
    action: "list",
    parameterType: "binary",
    pid: "acme",
  }),
  call("sap_cpi_manage_partner_directory", {
    category: "parameters",
    action: "get",
    parameterType: "binary",
    pid: "acme",
    id: "logo",
  }),

  // Diagnostic tools: what they read next depends on the answer.
  call(
    "sap_cpi_find_messages_by_business_key",
    { key: "4711", searchIn: "custom_header", headerName: "order_number" },
    ({ url }) => (url.pathname.endsWith("CustomHeaderProperties") ? list({ Log: FAILED_MESSAGE }) : undefined),
  ),
  call("sap_cpi_find_messages_by_business_key", { key: "4711", sinceHours: 24 }, failingTenant),
  call("sap_cpi_find_messages_by_business_key", { key: "4711", includeRelated: true }, failingTenant),
  call("sap_cpi_summarize_failures", { sinceHours: 24 }, failingTenant),
  call("sap_cpi_get_process_health", { integrationFlowId: "acme_orders" }, failingTenant),
  call("sap_cpi_summarize_failures", busyFlow.args, busyFlow.answer),
  call("sap_cpi_get_process_health", busyFlow.args, busyFlow.answer),
  call("sap_cpi_get_process_health", { integrationFlowId: "acme_orders", sinceHours: 48 }, downFlow),
  call("sap_cpi_list_ended_messages", sameSecond.args, sameSecond.answer),
  // The messages of one interface.
  call("sap_cpi_get_process_health", { integrationFlowId: "acme_orders", messageFilter: byHeader }, sharedFlow),
  call("sap_cpi_summarize_failures", { messageFilter: byHeader }, sharedFlow),
  call(
    "sap_cpi_summarize_failures",
    { messageFilter: { receiver: "ERP", applicationMessageType: "ORDERS" } },
    busyFlow.answer,
  ),
  call(
    "sap_cpi_find_messages_by_business_key",
    { key: "ORDERS", searchIn: "correlation_id", top: 50, includeRelated: true, messageFilter: byHeader },
    sharedFlow,
  ),
  call(
    "sap_cpi_find_messages_by_business_key",
    {
      key: "ORDERS",
      searchIn: "correlation_id",
      top: 1,
      status: "FAILED",
      messageFilter: { customHeader: byHeader.customHeader },
    },
    sharedFlow,
  ),
  call(
    "sap_cpi_find_messages_by_business_key",
    { key: "4711", searchIn: "custom_header", headerName: "order", messageFilter: byHeader },
    sharedFlow,
  ),
  call("sap_cpi_describe_integration_flow", { integrationFlowId: "acme_orders", version: "1.0.5" }, failingTenant),
  call(
    "sap_cpi_get_inbound_access_log",
    { fileName: "http_access_1_2026-12-19.log", application: "acmetmn" },
    ({ url }) => {
      const pathname = decodeURIComponent(url.pathname);
      if (pathname.endsWith("/$value")) return text('10.0.0.1 - - [19/Dec/2026:10:00:00 +0000] "GET / HTTP/1.1" 200 1');
      return pathname.includes("LogFiles(") ? entity({ LogFileType: "http" }) : undefined;
    },
  ),

  // The plan of a deployment goes on to the endpoints and messages of the version that runs.
  call("sap_cpi_manage_designtime_artifact", { action: "deploy", artifactId: "acme_orders" }, ({ url }) => {
    if (url.pathname.endsWith("/$value")) return new Response(Uint8Array.from(FLOW_ARCHIVE));
    return failingTenant({ method: "GET", url });
  }),

  // The kind of artifact decides about the address.
  ...["integration_flow", "script_collection", "message_mapping", "value_mapping"].map((artifactType) =>
    call(
      "sap_cpi_read_artifact_content",
      { action: "compare", artifactType, artifactId: "acme_orders", otherVersion: "1.0.4" },
      () => new Response(Uint8Array.from(FLOW_ARCHIVE)),
    ),
  ),

  ...["integration_flow", "script_collection"].flatMap((artifactType) => [
    call("sap_cpi_check_artifact", { action: "check_guidelines", artifactType, artifactId: "acme_orders" }),
    call(
      "sap_cpi_check_artifact",
      { action: "guideline_results", artifactType, artifactId: "acme_orders" },
      ({ url }) =>
        url.pathname.endsWith("/DesignGuidelineExecutionResults")
          ? list({ ExecutionId: "b609174e95564c0e" })
          : undefined,
    ),
  ]),

  call("sap_plan_change", {
    tool: "sap_cpi_manage_package",
    arguments: { action: "delete", packageId: "acme", force: true },
  }),

  // A move or a retry says in one way which messages it means, so a call with every argument is refused.
  ...[
    { jmsMessageId: "x-hex-01" },
    { messageIds: ["x-hex-01", "x-hex-02"] },
    { correlationId: "AGcorr", createdAfter: "2026-12-24T08:00:00Z", createdBefore: "2026-12-24T09:00:00+01:00" },
    { allMessages: true },
  ].flatMap((selection) => [
    call("sap_cpi_manage_messaging_queues", {
      action: "move_messages",
      sourceQueue: "acme.orders",
      targetQueue: "acme.aside",
      ...selection,
    }),
    call("sap_cpi_manage_messaging_queues", { action: "retry_messages", queueName: "acme.orders", ...selection }),
  ]),
  call("sap_cpi_manage_messaging_queues", {
    action: "list_messages",
    queueName: "acme.orders",
    mplId: "AGabc",
    sender: "shop",
    receiver: "erp",
    messageType: "ORDERS",
    applicationId: "4711",
    createdAfter: "2026-12-24T08:00:00Z",
    top: 500,
  }),

  // SAP takes message IDs or filters, so a call with every argument is refused.
  ...[
    { messageIds: ["x-hex-01"] },
    { correlationId: "AGcorr", mplId: "AGmpl", sender: "shop", receiver: "erp" },
  ].flatMap((selection) => [
    call("sap_eic_manage_messaging_queues", {
      action: "move_messages",
      sourceQueue: "acme.orders",
      targetQueue: "acme.aside",
      ...selection,
    }),
    call("sap_eic_manage_messaging_queues", { action: "retry_messages", queueName: "acme.orders", ...selection }),
  ]),

  // Edge Integration Cell takes the hex keys as its lists show them.
  ...["get", "update", "delete"].map((verb) =>
    call("sap_eic_manage_partner_directory", {
      action: `${verb}_alternative_partner`,
      hexagency: "41636D65",
      hexscheme: "41",
      hexid: "31",
      pid: "acme",
    }),
  ),

  // The value of a binary parameter is base64, and the text of a generated case isn't.
  ...["create", "update"].map((verb) =>
    call("sap_eic_manage_partner_directory", {
      action: `${verb}_binary_parameter`,
      pid: "acme",
      id: "certificate",
      contentType: "crt",
      value: "MIIBIjANBgkq",
    }),
  ),

  // Another name alone. The generated case has steps, which SAP replaces together with the rest.
  call("sap_oc_manage_formula", { action: "update", formulaId: 1, name: "acme" }),

  // Both directions of a switch that is no action of its own.
  call("sap_oc_manage_formula", { action: "set_active", formulaId: 1, instanceId: 2, active: false }),
];
