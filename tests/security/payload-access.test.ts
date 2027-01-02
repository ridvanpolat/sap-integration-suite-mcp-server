/**
 * tests/security/payload-access.test.ts
 *
 * ADR 0013: calls that return business payloads (message bodies, attachments, stored entries) are
 * refused unless MCP_ALLOW_PAYLOAD_ACCESS=true. The refusal happens before any request to SAP and is
 * written to the audit log. Metadata calls of the same tools stay available.
 */

import { describe, it, expect, afterEach } from "vitest";
import { connectHarness, textOf, CHARACTERIZATION_ENV, type ConnectedHarness } from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";
import { returnsPayload } from "../../src/core/access.js";
import { isPayloadPath, payloadRefusal } from "../../src/core/export-content.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { DEFAULT_TOOL_POLICY } from "../../src/core/tools.js";
import { expectRefused } from "../support/refused.js";
import { allTools } from "../support/tools.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** Every tool call that returns a payload, with the arguments it needs. */
const PAYLOAD_CALLS: Array<[string, Record<string, unknown>]> = [
  ["sap_eic_manage_message_store", { action: "get_entry_payload", entryId: "e1" }],
  ["sap_eic_manage_message_store", { action: "get_attachment_payload", attachmentId: "a1" }],
  [
    "sap_eic_manage_data_stores",
    { action: "get_entry_payload", entryId: "e1", dataStoreName: "DS", integrationFlow: "F1" },
  ],
  ["sap_eic_manage_data_stores", { action: "get_variable_payload", variableName: "V1", integrationFlow: "F1" }],
  ["sap_eic_manage_messaging_queues", { action: "get_message_payload", queueName: "Q1", jmsMessageId: "ID:1" }],
  ["sap_cpi_manage_messaging_queues", { action: "get_message_payload", queueName: "Q1", jmsMessageId: "ID:1" }],
  ["sap_em_consume_message", { queueName: "Q1" }],
];

const EXPORT_PAYLOAD_PATHS = [
  "/api/v1/MessageStoreEntries('e1')/$value",
  "/api/v1/MessageStoreEntryAttachments('a1')/$value",
  "/api/v1/MessageProcessingLogAttachments('a1')/$value",
  "/api/v1/MessageProcessingLogs('g1')/Attachments('a1')/$value",
  "/api/v1/TraceMessages(7875L)/$value",
  "/api/v1/BusinessDocumentPayloads('p1')/$value",
  "/api/v1/FunctionalAcknowledgements('a1')/$value",
  "/api/v1/TechnicalAcknowledgements('a1')/$value",
  "/api/v1/MessagingMessages(jmsMessageId='ID:1',queueName='Q1')/$value",
  "/api/v1/DataStoreEntries(Id='e1',DataStoreName='DS',IntegrationFlow='F1',Type='')/$value",
  "/api/v1/Variables(VariableName='V1',IntegrationFlow='F1')/$value",
  "/api/v1/LogFiles(Name='ljs_trace.log',Application='it-rt')/$value",
  "/api/v1/LogFileArchives(Scope='all',LogFileType='trace',NodeScope='worker')/$value",
  "/api/v1/messagestoreentries('e1')/%24value",
  // SAP's links from one object to another.
  "/api/v1/BusinessDocuments('d1')/SenderFunctionalAcknowledgement/$value",
  "/api/v1/BusinessDocuments('d1')/ReceiverTechnicalAcknowledgement/$value",
  "/api/v1/BusinessDocumentProcessingEvents('p1')/BusinessDocumentPayload/$value",
  "/api/v1/DataStores(DataStoreName='DS',IntegrationFlow='F1',Type='')/Entries(Id='e1')/$value",
];

/** Payloads in the JSON of Open Connectors: the values of a formula's steps, and the events of a connector. */
const CONNECTOR_PAYLOAD_PATHS = [
  ...["17", "steps/5/values", "17/errors", "17/step-values", "17/steps"].map(
    (run) => `/formulas/instances/executions/${run}`,
  ),
  ...["/formulas/instances/9/executions/errors", "/formulas/3/instances/executions/errors"],
  ...["/formulas/instances/9/executions", "/formulas/3/instances/9/executions"],
  ...["/instances/events", "/instances/events/AXe1", "/instances/9/events", "/instances/9/events/AXe1"],
  // In doubt as well: some servers leave out an ending or read a number in another form, and SAP may have more than it
  // publishes.
  ...["/instances/events.json", "/Instances/9/%65vents/", "/instances/0x9/events", "/instances/%2B9/events/objects"],
  ...[
    "/formulas/instances/executions/steps/5",
    "/formulas/instances/executions/0x11/",
    "/Formulas/9/Executions.json/17",
  ],
].map((path) => `/elements/api-v2${path}`);

/** Exchange properties of a traced message, which can hold its body. OData has them as JSON, also through a link. */
const PROPERTIES_OF_TRACE: Array<Record<string, unknown>> = [
  { path: "/api/v1/TraceMessages(1L)/ExchangeProperties" },
  { path: "/api/v1/TraceMessages(1L)/%45xchangeProperties/" },
  { path: "/api/v1/TraceMessageExchangeProperties(TraceId=1L,Name='order')/Value" },
  { domain: "edge-integration-cell", path: "/local/api/v1/TraceMessages(1L)/ExchangeProperties" },
  { path: "/api/v1/TraceMessages(1L)", query: { $expand: "Properties,ExchangeProperties" } },
  { path: "/api/v1/MessageProcessingLogs('g1')", query: { $expand: "Runs/RunSteps/TraceMessages/exchangeproperties" } },
  { path: "/api/v1/TraceMessages(1L)", query: { " $EXPAND ": "ExchangeProperties" } },
  { path: "/api/v1/TraceMessages(1L)", query: { expand: "ExchangeProperties" } },
  // Behind another server the option starts at the `&`, and some servers start one at a `;`.
  { path: "/api/v1/TraceMessages(1L)", query: { $top: "1&$expand=ExchangeProperties" } },
  ...[
    "$skiptoken=1&%24expand=ExchangeProperties",
    "$top=1;$expand=ExchangeProperties",
    "$expand=Exchange%50roperties",
    "$expand=Exchange%2550roperties",
    "%2524expand=ExchangeProperties",
    "$%65xpand=ExchangeProperties",
    "$expand=Runs($expand=RunSteps($expand=TraceMessages($expand=ExchangeProperties)))",
  ].map((query) => ({ nextLink: `https://cpi.example.test/api/v1/TraceMessages?${query}` })),
];
/** What people can name like these properties. */
const NAMED_LIKE_PROPERTIES: Array<[domain: string, path: string]> = [
  ["cloud-integration", "/api/v1/IntegrationDesigntimeArtifacts(Id='ExchangeProperties',Version='active')"],
  ["event-mesh", "/sap-event-mesh/rest/api/v1/queues/exchangeProperties"],
  ["open-connectors", "/elements/api-v2/instances/9/objects/ExchangeProperties/definitions"],
  ["open-connectors", "/elements/api-v2/vdrs/ExchangeProperties"],
];

/** The tools that can follow SAP's links from the log of a message, with the other options that they send. */
const EXPANDING: Array<[tool: string, args: Record<string, unknown>, options: string[]]> = [
  ["sap_cpi_query_entities", { entity: "MessageProcessingLogs" }, ["filter", "select", "orderBy", "skiptoken"]],
  ["sap_cpi_get_entity", { entity: "MessageProcessingLogs", id: "g1" }, ["select"]],
  ["sap_eic_query_entities", { entity: "MessageProcessingLogs" }, ["filter", "select", "orderBy"]],
  ["sap_eic_get_message_processing_logs", { action: "list" }, ["filter", "orderBy"]],
];

/** A run of a formula as SAP's `GetFormulaExecution` describes it, with the values of a step. */
const VALUES = Object.entries({
  "trigger.args": '{"name":"Anna Example"}',
  "getContact.request.method": "GET",
  "getContact.request.path": "/hubs/crm/contacts/7",
  "getContact.request.headers": '{"Accept":"application/json"}',
  "getContact.request.body": "",
  "getContact.response.code": "404",
  "getContact.response.body": '{"name":"Anna Example"}',
  "getContact.error": "Not found",
  "isKnown.continue": "false",
  // Parts of a body or of what started the run can have the names of what says how a step went.
  "trigger.args.error": "Anna Example",
  "trigger.args.request.path": "/contacts/Anna Example",
  "getContact.request.query.error": "Anna Example",
  "getContact.response.body.error": "Anna Example",
  // With the name of a secret in front.
  "getToken.response.body": '{"name":"Anna Example"}',
}).map(([key, value], i) => ({ id: String(i), key, value }));
const runWith = (stepExecutionValues: unknown) => ({
  id: 17,
  status: "failed",
  stepExecutions: [{ id: 5, stepName: "getContact", status: "failed", stepExecutionValues }],
});
const RUNS: Array<[args: Record<string, unknown>, answer: (run: object) => unknown]> = [
  [{ action: "get_execution", executionId: 17 }, (run) => run],
  [{ action: "list_executions", instanceId: 9 }, (run) => [run]],
  [{ action: "execute", instanceId: 9 }, (run) => [run]],
];

/** Values that SAP doesn't publish. Nobody can tell what they would return. */
const UNKNOWN_VALUES: Array<[domain: string, path: string]> = [
  ["cloud-integration", "/api/v1/StringParameters(Pid='acme',Id='host')/Value/$value"],
  ["cloud-integration", "/api/v1/KeystoreEntries('61')/$value"],
  ["cloud-integration", "/api/v1/ArchivedMessages('a1')/%24VALUE/"],
  ["api-management", "/apiportal/api/1.0/Management.svc/KeyMapEntryValues(map_name='m',name='n')/value/$value"],
  ["edge-integration-cell", "/local/api/v1/ArchivedMessages('a1')/$value"],
  ["open-connectors", "/elements/api-v2/formulas/$value"],
];

describe("the body of a message", () => {
  const ON = { ...CHARACTERIZATION_ENV, MCP_ALLOW_PAYLOAD_ACCESS: "true", MCP_ENABLE_EXPORT_TOOL: "true" };
  /** A message of somebody's business. Its form isn't one of SAP's. */
  const rows = [
    { name: "secretary", value: { first: "Anna", room: "12" } },
    { key: "tokens", value: ["a", "b"] },
    { Name: "Authorization", Value: "group 7" },
    { name: "token_field", defaultValue: "none" },
  ];
  /** Nobody but SAP has these names together. */
  const ofSap = [
    { ParameterKey: "db_password", ParameterValue: "tiger" },
    { key: "oauth.api.secret", propertyValue: "tiger", defaultValue: "tiger" },
  ];
  const MASKED = [
    { ParameterKey: "db_password", ParameterValue: "[REDACTED]" },
    { key: "oauth.api.secret", propertyValue: "[REDACTED]", defaultValue: "[REDACTED]" },
  ];

  it.each<[tool: string, args: Record<string, unknown>]>([
    ...PAYLOAD_CALLS,
    ...EXPORT_PAYLOAD_PATHS.map((path): [string, Record<string, unknown>] => [
      "sap_export_get",
      { domain: "cloud-integration", path },
    ]),
  ])("shows a value next to a name, unless both are SAP's: %s %j", async (name, args) => {
    h = await connectHarness(ON);
    const body = { rows, ofSap, password: "tiger" };
    h.recorder.respondWith(() => Response.json(body, { headers: { "x-message-id": "m1" } }));
    const result = await h.client.callTool({ name, arguments: args });
    expect(result.isError ?? false, textOf(result)).toBe(false);
    const shown = JSON.stringify(JSON.parse(textOf(result)));
    expect(shown).toContain(JSON.stringify({ rows, ofSap: MASKED, password: "[REDACTED]" }));
  });
});

const OFF = { ...CHARACTERIZATION_ENV, MCP_ALLOW_PAYLOAD_ACCESS: "false" };
/** Every tool and action is listed, so the calls reach the pipeline and are refused by code. */
const OFF_ALL_LISTED = { ...OFF, MCP_TOOL_VISIBILITY: "all" };

describe("payload access is off by default", () => {
  it("the setting defaults to off and the default tool policy refuses payloads", () => {
    expect(parseEnvConfig({}).payloadAccess).toBe(false);
    expect(parseEnvConfig({ MCP_ALLOW_PAYLOAD_ACCESS: "true" }).payloadAccess).toBe(true);
    expect(parseEnvConfig({ MCP_ALLOW_PAYLOAD_ACCESS: "false" }).payloadAccess).toBe(false);
    expect(DEFAULT_TOOL_POLICY.payloadAccess).toBe(false);
  });

  it.each(PAYLOAD_CALLS)("refuses %s %j before any request to SAP", async (name, args) => {
    h = await connectHarness(OFF_ALL_LISTED);
    const out = captureStderr();
    let result;
    try {
      result = await h.client.callTool({ name, arguments: args });
    } finally {
      out.restore();
    }
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^\[PAYLOAD_ACCESS_DISABLED\] .*MCP_ALLOW_PAYLOAD_ACCESS=true/);
    expect(h.recorder.calls).toHaveLength(0);
    expect(out.events("audit")).toEqual([
      expect.objectContaining({ toolName: name, outcome: "denied", errorCode: "PAYLOAD_ACCESS_DISABLED" }),
    ]);
  });

  it.each(PAYLOAD_CALLS)("refuses %s %j with the default tool list as well", async (name, args) => {
    h = await connectHarness(OFF);
    const out = captureStderr();
    try {
      await expectRefused(h.client.callTool({ name, arguments: args }));
    } finally {
      out.restore();
    }
    expect(h.recorder.calls).toHaveLength(0);
    expect(out.events("audit")).toEqual([
      expect.objectContaining({ toolName: name, errorCode: "PAYLOAD_ACCESS_DISABLED", offered: false }),
    ]);
  });

  it("keeps the metadata actions of the same tools", async () => {
    h = await connectHarness(OFF);
    for (const [name, args] of [
      ["sap_eic_manage_message_store", { action: "get_entry", entryId: "e1" }],
      ["sap_eic_manage_message_store", { action: "list_attachments", entryId: "e1" }],
      ["sap_eic_manage_messaging_queues", { action: "list_messages", queueName: "Q1" }],
    ] as Array<[string, Record<string, unknown>]>) {
      const result = await h.client.callTool({ name, arguments: args });
      expect(result.isError, `${name} ${JSON.stringify(args)}: ${textOf(result)}`).not.toBe(true);
    }
    expect(h.recorder.calls.filter((c) => c.kind === "api")).toHaveLength(3);
  });
});

describe("payload access turned on", () => {
  it.each(PAYLOAD_CALLS)("serves %s %j", async (name, args) => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_ALLOW_PAYLOAD_ACCESS: "true" });
    const result = await h.client.callTool({ name, arguments: args });
    expect(textOf(result)).not.toContain("PAYLOAD_ACCESS_DISABLED");
    expect(h.recorder.calls.filter((c) => c.kind === "api").length).toBeGreaterThan(0);
  });
});

describe("export tool", () => {
  const exportCall = (path: string, format = "binary", domain = "cloud-integration") => ({
    name: "sap_export_get",
    arguments: { domain, path, format },
  });

  it.each(EXPORT_PAYLOAD_PATHS)("refuses the payload path %s while payload access is off", async (path) => {
    h = await connectHarness(OFF);
    const out = captureStderr();
    let result;
    try {
      result = await h.client.callTool(exportCall(path));
    } finally {
      out.restore();
    }
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^\[PAYLOAD_ACCESS_DISABLED\] /);
    expect(h.recorder.calls).toHaveLength(0);
    expect(out.events("audit")).toEqual([
      expect.objectContaining({ toolName: "sap_export_get", outcome: "denied", errorCode: "PAYLOAD_ACCESS_DISABLED" }),
    ]);
  });

  it("refuses a pagination link to a payload as well", async () => {
    h = await connectHarness(OFF);
    const result = await h.client.callTool({
      name: "sap_export_get",
      arguments: {
        domain: "cloud-integration",
        nextLink: "https://cpi.example.test/api/v1/MessageStoreEntries('e1')/$value?x=1",
      },
    });
    expect(textOf(result)).toMatch(/^\[PAYLOAD_ACCESS_DISABLED\] /);
    expect(h.recorder.calls).toHaveLength(0);
  });

  it("refuses the payloads in the JSON of Open Connectors", async () => {
    h = await connectHarness(OFF);
    for (const path of CONNECTOR_PAYLOAD_PATHS) {
      const result = await h.client.callTool(exportCall(path, "json", "open-connectors"));
      expect(textOf(result), path).toMatch(
        /^\[PAYLOAD_ACCESS_DISABLED\] The (?:runs of a formula|events of a connector) .*MCP_ALLOW_PAYLOAD_ACCESS=true/,
      );
    }
    expect(h.recorder.calls).toHaveLength(0);
  });

  it("returns the steps of a formula, what happened to the events, and an object with that name", async () => {
    h = await connectHarness(OFF);
    const paths = [
      ...["/formulas/3/steps", "/formulas/instances/9", "/metrics/formula-executions"],
      ...["/formulas/analytics/steps", "/instances/events/analytics/accounts", "/instances/events/dispositions"],
      ...["/instances/event-polling-disabled", "/jobs/executions", "/elements/shop/events", "/metrics/events"],
      ...["/instances/9/objects/events/definitions", "/instances/objects/events/definitions"],
      ...["/instances/9/transformations/events", "/instances/transformations/events"],
      ...["/instances/9/docs/events", "/instances/docs/events"],
      ...["/instances/9/configuration/events", "/instances/configuration/events"],
    ];
    for (const path of paths) {
      const result = await h.client.callTool(exportCall(`/elements/api-v2${path}`, "json", "open-connectors"));
      expect(result.isError, `${path}: ${textOf(result)}`).not.toBe(true);
    }
    expect(h.recorder.calls.filter((c) => c.kind === "api")).toHaveLength(paths.length);
  });

  it("goes by the names of SAP, also if a gateway has the same ones in front of them", async () => {
    h = await connectHarness({
      ...OFF,
      SAP_EIC_URL: "https://gw.example.test/instances/acme",
      SAP_OC_URL: "https://gw.example.test/instances/acme/elements/api-v2",
    });
    const pods = "/local/api/eic/v1/Components/WORKER/Pods/p1/Events";
    expect(textOf(await h.client.callTool(exportCall(pods, "json", "edge-integration-cell")))).toContain(
      '"status":200',
    );
    const events = exportCall("/instances/events", "json", "open-connectors");
    expect(textOf(await h.client.callTool(events))).toMatch(/^\[PAYLOAD_ACCESS_DISABLED\] /);
    expect(h.recorder.calls.filter((c) => c.kind === "api")).toHaveLength(1);
  });

  it.each(PROPERTIES_OF_TRACE)("refuses the exchange properties of a traced message: %j", async (address) => {
    const call = { name: "sap_export_get", arguments: { domain: "cloud-integration", ...address } };
    h = await connectHarness(OFF);
    expect(textOf(await h.client.callTool(call))).toMatch(
      /^\[PAYLOAD_ACCESS_DISABLED\] .*exchange properties.*MCP_ALLOW_PAYLOAD_ACCESS=true/,
    );
    expect(h.recorder.calls).toHaveLength(0);
    await h.close();
    h = await connectHarness(CHARACTERIZATION_ENV);
    expect((await h.client.callTool(call)).isError).not.toBe(true);
  });

  it("returns everything else about a traced message, and whatever somebody has named like its properties", async () => {
    h = await connectHarness(OFF);
    for (const [domain, path, query] of [
      [
        "cloud-integration",
        "/api/v1/TraceMessages(1L)",
        { $expand: "Properties", $filter: "MplId eq 'ExchangeProperties'" },
      ],
      ["cloud-integration", "/api/v1/TraceMessages(1L)/Properties", {}],
      ...NAMED_LIKE_PROPERTIES.map(([name, address]) => [name, address, {}] as const),
    ] as const) {
      const result = await h.client.callTool({ name: "sap_export_get", arguments: { domain, path, query } });
      expect(result.isError, `${path}: ${textOf(result)}`).not.toBe(true);
    }
  });

  it.each(["true", "false"])("refuses a value that SAP doesn't publish, with MCP_REDACT_SECRETS=%s", async (masks) => {
    h = await connectHarness({ ...OFF, MCP_REDACT_SECRETS: masks });
    for (const [domain, path] of UNKNOWN_VALUES) {
      for (const format of ["json", "binary"]) {
        const result = await h.client.callTool(exportCall(path, format, domain));
        expect(textOf(result), path).toMatch(
          /^\[PAYLOAD_ACCESS_DISABLED\] SAP's definitions have no '\/\$value' at this path.*=true.* as JSON, without '\/\$value'/,
        );
      }
    }
    expect(h.recorder.calls).toHaveLength(0);
  });

  it("sends each of them as it is with MCP_ALLOW_PAYLOAD_ACCESS=true", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_REDACT_SECRETS: "false" });
    const connector = CONNECTOR_PAYLOAD_PATHS.map((path): [string, string] => ["open-connectors", path]);
    const all = [...UNKNOWN_VALUES, ...connector];
    for (const [domain, path] of all) {
      const result = await h.client.callTool(exportCall(path, "binary", domain));
      expect(result.isError, `${path}: ${textOf(result)}`).not.toBe(true);
    }
    const sent = h.recorder.calls.filter((c) => c.kind === "api").map(({ url }) => new URL(url).pathname);
    expect(sent).toEqual(all.map(([, path]) => path));
  });

  it("returns the files of a partner, the one value without an address in SAP's definitions", async () => {
    h = await connectHarness(OFF);
    const path = "/api/v1/BinaryParameters(Pid='acme',Id='mapping')/Value/$value";
    const result = await h.client.callTool(exportCall(path));
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(h.recorder.calls.at(-1)?.url).toBe(`https://cpi.example.test${path}`);
  });

  it("still exports design-time content and entity metadata", async () => {
    h = await connectHarness(OFF);
    for (const [path, format] of [
      ["/api/v1/IntegrationDesigntimeArtifacts(Id='Flow_1',Version='active')/$value", "binary"],
      ["/api/v1/MessageStoreEntries('e1')", "json"],
      ["/api/v1/MessageProcessingLogs('g1')/ErrorInformation/$value", "binary"],
      // The way that the refusal of a single field names.
      ["/api/v1/StringParameters(Pid='acme',Id='host')/Value", "json"],
    ] as const) {
      const result = await h.client.callTool(exportCall(path, format));
      expect(result.isError, `${path}: ${textOf(result)}`).not.toBe(true);
    }
    expect(h.recorder.calls.filter((c) => c.kind === "api")).toHaveLength(4);
  });

  it("exports payload paths with MCP_ALLOW_PAYLOAD_ACCESS=true", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_ALLOW_PAYLOAD_ACCESS: "true" });
    const result = await h.client.callTool(exportCall("/api/v1/MessageStoreEntries('e1')/$value"));
    expect(result.isError).not.toBe(true);
  });
});

describe("links that lead to a payload", () => {
  const expand = "Runs/RunSteps/TraceMessages/ExchangeProperties";

  it.each(EXPANDING)("aren't followed while payload access is off: %s", async (name, args) => {
    h = await connectHarness(OFF);
    const call = { name, arguments: { ...args, expand } };
    for (const links of [expand, "exchangeproperties", "Exchange%50roperties", "Exchange%2550roperties"]) {
      expect(textOf(await h.client.callTool({ name, arguments: { ...args, expand: links } }))).toMatch(
        /^\[PAYLOAD_ACCESS_DISABLED\] .*exchange properties.*MCP_ALLOW_PAYLOAD_ACCESS=true/,
      );
    }
    expect(h.recorder.calls).toHaveLength(0);
    const other = await h.client.callTool({ name, arguments: { ...args, expand: "CustomHeaderProperties" } });
    expect(other.isError, textOf(other)).not.toBe(true);
    await h.close();
    h = await connectHarness(CHARACTERIZATION_ENV);
    expect((await h.client.callTool(call)).isError).not.toBe(true);
    expect(h.recorder.calls.at(-1)?.url).toContain("ExchangeProperties");
  });

  it.each(EXPANDING)("aren't followed from another option either: %s", async (name, args, options) => {
    h = await connectHarness(OFF);
    for (const option of options) {
      for (const text of [`1&$expand=${expand}`, `1;$expand=${expand}`, `1%26%24expand%3D${expand}`]) {
        expect(textOf(await h.client.callTool({ name, arguments: { ...args, [option]: text } })), text).toMatch(
          /^\[PAYLOAD_ACCESS_DISABLED\] .*exchange properties/,
        );
      }
    }
    expect(h.recorder.calls).toHaveLength(0);
    for (const option of options) {
      const other = await h.client.callTool({ name, arguments: { ...args, [option]: "Name eq 'ExchangeProperties'" } });
      expect(other.isError, textOf(other)).not.toBe(true);
    }
    expect(h.recorder.calls.filter(({ kind }) => kind === "api")).toHaveLength(options.length);
  });

  it("aren't followed from a filter that is an object", async () => {
    h = await connectHarness(OFF);
    for (const text of [`SHOP&$expand=${expand}`, `SHOP%26%24expand%3D${expand}`]) {
      for (const messageFilter of [{ sender: text }, { customHeader: { name: "Type", value: text } }]) {
        for (const [name, args] of [
          ["sap_cpi_summarize_failures", {}],
          ["sap_cpi_get_process_health", { integrationFlowId: "Flow_1" }],
          ["sap_cpi_find_messages_by_business_key", { key: "4711" }],
        ] as const) {
          const result = await h.client.callTool({ name, arguments: { ...args, messageFilter } });
          expect(textOf(result), name).toMatch(/^\[PAYLOAD_ACCESS_DISABLED\] .*exchange properties/);
        }
      }
    }
    expect(h.recorder.calls).toHaveLength(0);
  });

  it("can stand in a text that this server looks for", async () => {
    h = await connectHarness(OFF);
    const args = { fileName: "http_access.log", application: "node", contains: `TraceMessages(1L)?$expand=${expand}` };
    const result = await h.client.callTool({ name: "sap_cpi_get_inbound_access_log", arguments: args });
    expect(textOf(result)).not.toContain("PAYLOAD_ACCESS_DISABLED");
    const sent = h.recorder.calls.filter(({ kind }) => kind === "api").map(({ url }) => url);
    expect(sent).toHaveLength(1);
    expect(sent.join()).not.toMatch(/expand/);
  });

  it("lead to something else in the services that trace no messages", async () => {
    h = await connectHarness(OFF);
    for (const [name, args] of [
      ["sap_apim_query_entities", { entity: "APIProxies", expand: "exchangeProperties" }],
      [
        "sap_export_get",
        { domain: "api-management", path: "/apiportal/api/1.0/Management.svc/APIProxies?$expand=exchangeProperties" },
      ],
      ["sap_export_get", { domain: "open-connectors", path: "/elements/api-v2/orders?expand=exchangeProperties" }],
    ] as const) {
      const result = await h.client.callTool({ name, arguments: args });
      expect(textOf(result), name).not.toContain("PAYLOAD_ACCESS_DISABLED");
      expect(h.recorder.calls.at(-1)?.url, name).toContain("expand=exchangeProperties");
    }
  });

  it("can stand in what a change saves", async () => {
    h = await connectHarness(OFF);
    const description = `Reads https://cpi.example.test/api/v1/MessageProcessingLogs?$top=1&$expand=${expand}`;
    for (const action of ["create", "update"]) {
      const args = { action, packageId: "Log", name: "Log", description };
      const result = await h.client.callTool({ name: "sap_cpi_manage_package", arguments: args });
      expect(result.isError, textOf(result)).not.toBe(true);
    }
    expect(h.recorder.calls.filter(({ kind, method }) => kind === "api" && method.startsWith("P"))).toHaveLength(2);
  });

  it("are in the same argument of every tool", async () => {
    const named = (await allTools()).flatMap(({ inputSchema }) =>
      Object.entries(inputSchema).filter(([, { description = "" }]) => /\bexpand/i.test(description)),
    );
    expect(named.length).toBeGreaterThan(5);
    expect([...new Set(named.map(([argument]) => argument))]).toEqual(["expand"]);
  });
});

describe("the run of a formula", () => {
  const NOT_SHOWN = "[PAYLOAD_ACCESS_DISABLED]";
  const read = async (env: Record<string, string>, args: Record<string, unknown>, answer: unknown) => {
    h = await connectHarness({ ...env, MCP_STRUCTURED_RESULTS: "all" });
    h.recorder.respondWith(() => Response.json(answer));
    const result = await h.client.callTool({ name: "sap_oc_manage_formula", arguments: args });
    expect(result.isError, textOf(result)).not.toBe(true);
    return { data: JSON.parse(textOf(result)) as unknown, structured: JSON.stringify(result.structuredContent) };
  };

  it.each(RUNS)("says how each step went, and not what it sent and received: %j", async (args, answer) => {
    const course = ["request.method", "request.path", "request.body", "response.code", "error"];
    const open = new Set([...course.map((name) => `getContact.${name}`), "isKnown.continue"]);
    const shown = VALUES.map((row) => (open.has(row.key) ? row : { ...row, value: NOT_SHOWN }));
    const { data, structured } = await read(OFF, args, answer(runWith(VALUES)));
    expect(data).toEqual(answer(runWith(shown)));
    expect(structured).toContain(NOT_SHOWN);
    expect(structured).not.toContain("Anna Example");
  });

  it.each(RUNS)("says it of a step with a dot in its name too: %j", async (args, answer) => {
    const values = (of: string) =>
      Object.entries({
        "v1.getContact.response.code": "404",
        "v1.getContact.error": "Not found",
        "v1.getContact.response.body": of,
        "v1.getContact.response.body.error": of,
        "trigger.args.error": of,
        "v2.getContact.error": of,
      }).map(([key, value], i) => ({ id: String(i), key, value }));
    const run = (of: string) => {
      const { stepExecutions, ...rest } = runWith(values(of));
      return { ...rest, stepExecutions: stepExecutions.map((step) => ({ ...step, stepName: "v1.getContact" })) };
    };
    const { data } = await read(OFF, args, answer(run("Anna Example")));
    expect(data).toEqual(answer(run(NOT_SHOWN)));
  });

  it.each(RUNS)("has all of it with payload access, except for secrets: %j", async (args, answer) => {
    const { data } = await read(CHARACTERIZATION_ENV, args, answer(runWith(VALUES)));
    const shown = VALUES.map((row) => (row.key === "getToken.response.body" ? { ...row, value: "[REDACTED]" } : row));
    expect(data).toEqual(answer(runWith(shown)));
  });

  it.each<[sent: unknown, shown: unknown]>([
    [[{ id: "1", value: "Anna Example" }], [{ id: "1", value: NOT_SHOWN }]],
    [[{ key: 404, value: { name: "Anna Example" } }], [{ key: 404, value: NOT_SHOWN }]],
    [[{ key: "step.out", text: "Anna Example", value: null }], [{ key: "step.out", text: NOT_SHOWN, value: null }]],
    [["Anna Example"], [NOT_SHOWN]],
    [{ "step.response.body": "Anna Example" }, NOT_SHOWN],
    [null, null],
  ])("shows no value in a form that SAP doesn't publish: %j", async (sent, shown) => {
    const { data } = await read(OFF, { action: "get_execution", executionId: 17 }, runWith(sent));
    expect(data).toEqual(runWith(shown));
  });

  it.each(RUNS)("shows no text in a field that SAP doesn't publish: %j", async (args, answer) => {
    const person = { name: "Anna Example" };
    const more = {
      response: "Anna Example",
      trigger: person,
      log: ["Anna Example"],
      retries: 3,
      async: true,
      note: "",
    };
    const hidden = { response: NOT_SHOWN, trigger: NOT_SHOWN, log: NOT_SHOWN, retries: 3, async: true, note: "" };
    // These are in SAP's definition.
    const published = {
      formulaInstanceId: "9",
      createdDate: "2026-12-24T08:00:00Z",
      updatedDate: "2026-12-24T08:00:02Z",
    };
    const value = { id: "1", key: "getContact.error", value: "Not found" };
    const run = (fields: object, values: object[]) => {
      const { stepExecutions, ...rest } = runWith(values);
      const steps = stepExecutions.map((step) => ({ ...step, ...published, ...fields }));
      return { ...rest, id: "17", ...published, ...fields, stepExecutions: steps };
    };
    const { data } = await read(OFF, args, answer(run(more, [{ ...value, body: "Anna Example" }])));
    expect(data).toEqual(answer(run(hidden, [{ ...value, body: NOT_SHOWN }])));
  });

  it.each(["text/plain", "text/json", "application/octet-stream", "application/vnd.sap+json"])(
    "isn't shown if SAP sends it as %s",
    async (type) => {
      h = await connectHarness(OFF);
      h.recorder.respondWith(
        () => new Response(JSON.stringify(runWith(VALUES)), { headers: { "content-type": type } }),
      );
      for (const [args] of RUNS) {
        const text = textOf(await h.client.callTool({ name: "sap_oc_manage_formula", arguments: args }));
        expect(text, JSON.stringify(args)).toContain(NOT_SHOWN);
        expect(text).not.toContain("Anna Example");
      }
    },
  );

  it("can be empty", async () => {
    h = await connectHarness(OFF);
    h.recorder.respondWith(() => new Response(null, { status: 204 }));
    const args = { action: "get_execution", executionId: 17 };
    const result = await h.client.callTool({ name: "sap_oc_manage_formula", arguments: args });
    expect(result.isError, textOf(result)).not.toBe(true);
    expect(textOf(result)).not.toContain(NOT_SHOWN);
  });
});

describe("payload classification", () => {
  it("recognises payload paths by their last entity and a $value segment", () => {
    for (const path of EXPORT_PAYLOAD_PATHS) expect(isPayloadPath(path), path).toBe(true);
    expect(isPayloadPath("https://cpi.example.test/api/v1/MessageStoreEntries('e1')/$value?a=b")).toBe(true);
    for (const path of [
      "/api/v1/MessageStoreEntries('e1')",
      "/api/v1/MessageStoreEntries",
      "/api/v1/IntegrationDesigntimeArtifacts(Id='F',Version='active')/$value",
      "/api/v1/IntegrationPackages('P')/$value",
      "/api/v1/MessageProcessingLogs('g1')/ErrorInformation/$value",
      "/api/v1/KeystoreEntries('abc')/Certificate/$value",
      "/$value",
      "",
    ]) {
      expect(isPayloadPath(path), path).toBe(false);
    }
  });

  it("looks for a link in the query of an address, and in the one beside it", () => {
    const [address, link] = ["/api/v1/TraceMessages(1L)", "$expand=ExchangeProperties"];
    expect(payloadRefusal("cloud-integration", `${address}?${link}`)).toMatch(/exchange properties/);
    expect(payloadRefusal("cloud-integration", address, { $expand: "ExchangeProperties" })).toMatch(
      /exchange properties/,
    );
    expect(payloadRefusal("cloud-integration", `${address}?$expand=Properties`, { $top: 1 })).toBeUndefined();
    expect(payloadRefusal("event-mesh", `${address}?${link}`)).toBeUndefined();
  });

  it("marks payload calls from the access specification", () => {
    expect(returnsPayload({ level: "read", payload: true }, {})).toBe(true);
    expect(returnsPayload({ level: "read" }, { action: "get_entry_payload" })).toBe(false);
    const byAction = { level: "read", payload: { field: "action", values: ["get_entry_payload"] } } as const;
    expect(returnsPayload(byAction, { action: "get_entry_payload" })).toBe(true);
    expect(returnsPayload(byAction, { action: "get_entry" })).toBe(false);
    expect(returnsPayload(byAction, {})).toBe(false);
  });
});
