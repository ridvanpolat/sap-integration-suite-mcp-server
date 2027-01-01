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
import { isPayloadPath } from "../../src/core/export-content.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { DEFAULT_TOOL_POLICY } from "../../src/core/tools.js";
import { expectRefused } from "../support/refused.js";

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
  const exportCall = (path: string, format = "binary") => ({
    name: "sap_export_get",
    arguments: { domain: "cloud-integration", path, format },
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

  it("still exports design-time content and entity metadata", async () => {
    h = await connectHarness(OFF);
    for (const [path, format] of [
      ["/api/v1/IntegrationDesigntimeArtifacts(Id='Flow_1',Version='active')/$value", "binary"],
      ["/api/v1/MessageStoreEntries('e1')", "json"],
      ["/api/v1/MessageProcessingLogs('g1')/ErrorInformation/$value", "binary"],
    ] as const) {
      const result = await h.client.callTool(exportCall(path, format));
      expect(result.isError, `${path}: ${textOf(result)}`).not.toBe(true);
    }
    expect(h.recorder.calls.filter((c) => c.kind === "api")).toHaveLength(3);
  });

  it("exports payload paths with MCP_ALLOW_PAYLOAD_ACCESS=true", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_ALLOW_PAYLOAD_ACCESS: "true" });
    const result = await h.client.callTool(exportCall("/api/v1/MessageStoreEntries('e1')/$value"));
    expect(result.isError).not.toBe(true);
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

  it("marks payload calls from the access specification", () => {
    expect(returnsPayload({ level: "read", payload: true }, {})).toBe(true);
    expect(returnsPayload({ level: "read" }, { action: "get_entry_payload" })).toBe(false);
    const byAction = { level: "read", payload: { field: "action", values: ["get_entry_payload"] } } as const;
    expect(returnsPayload(byAction, { action: "get_entry_payload" })).toBe(true);
    expect(returnsPayload(byAction, { action: "get_entry" })).toBe(false);
    expect(returnsPayload(byAction, {})).toBe(false);
  });
});
