/**
 * tests/domains/DiagnosticsOutput.test.ts
 *
 * The structured form of the diagnostic tools (ADR 0016): what it says, and that no answer of SAP,
 * whatever type a field has, breaks the schema that the tool declares.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";
import { closed, problemsOf } from "../support/structured-results.js";
import { NOW, sapMessageLog } from "../support/sap-message-log.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

const DAY = 86_400_000;
const sapDate = (ms: number) => `/Date(${ms})/`;
const list = (...results: unknown[]) => Response.json({ d: { results, __count: String(results.length) } });
const text = (body: string) => new Response(body, { headers: { "content-type": "text/plain" } });

const LOG_LINE = `10.0.0.1 - shop [31/Dec/2025:10:00:00 +0100] "POST /http/acme/orders HTTP/1.1" 401 12`;

const messages = sapMessageLog({
  runs: [
    { guid: "AGok", hoursAgo: 3 },
    { guid: "AGfailed", status: "FAILED", error: "Connection refused", hoursAgo: 2, headers: { order: "4711" } },
    { guid: "AGretry", status: "RETRY", error: "Timeout after 30 s", hoursAgo: 1, headers: { order: "4711" } },
  ],
});

/** A tenant with something to report for each of the tools. */
const tenant: StubResponder = (request) => {
  const path = decodeURIComponent(request.url.pathname);
  if (path.includes("/IntegrationRuntimeArtifacts(")) {
    return Response.json({
      d: {
        Id: "acme_orders",
        Status: "STARTED",
        Type: "INTEGRATION_FLOW",
        Version: "1.0.7",
        DeployedBy: "jo@acme.example",
        DeployedOn: sapDate(NOW - 5 * DAY),
      },
    });
  }
  if (path.endsWith("/KeystoreEntries")) {
    return list(
      {
        Alias: "acme_tls",
        Type: "Certificate",
        Owner: "Tenant Administrator",
        KeyType: "RSA",
        SubjectDN: "CN=acme",
        ValidNotAfter: sapDate(NOW + 9 * DAY),
      },
      { Alias: "globex_old", Type: "Certificate", Owner: "Tenant Administrator", ValidNotAfter: sapDate(NOW - DAY) },
    );
  }
  if (path.endsWith("/CertificateUserMappings"))
    return list({ Id: "7", User: "shop", ValidUntil: sapDate(NOW + 2 * DAY) });
  if (path.endsWith("/LogFiles")) {
    return list({ Name: "http_access.log", Application: "acme_node", Size: "2048", LastModified: sapDate(NOW - DAY) });
  }
  if (path.includes("/LogFiles(") && path.endsWith("/$value")) return text(`${LOG_LINE}\nno access log line\n`);
  if (path.includes("/LogFiles("))
    return Response.json({ d: { LogFileType: "http", LastModified: sapDate(NOW - DAY) } });
  return messages(request);
};

const CALLS: ReadonlyArray<[string, Record<string, unknown>]> = [
  ["sap_cpi_find_messages_by_business_key", { key: "AGfailed", searchIn: "message_guid" }],
  ["sap_cpi_find_messages_by_business_key", { key: "AGfailed", searchIn: "message_guid", includeRelated: true }],
  ["sap_cpi_find_messages_by_business_key", { key: "4711", searchIn: "custom_header", headerName: "order" }],
  ["sap_cpi_summarize_failures", {}],
  ["sap_cpi_get_process_health", { integrationFlowId: "acme_orders" }],
  ["sap_cpi_check_expiring_security_material", {}],
  ["sap_cpi_get_inbound_access_log", {}],
  ["sap_cpi_get_inbound_access_log", { fileName: "http_access.log", application: "acme_node" }],
];

async function start(answer: StubResponder) {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_CUSTOMER: "acme" });
  captureStderr();
  freezeNondeterminism();
  h.recorder.respondWith(answer);
  const { tools } = await h.client.listTools();
  return new Map(tools.map((tool) => [tool.name, closed(tool.outputSchema ?? {})]));
}

describe("an answer with odd values", () => {
  const ODD: readonly unknown[] = [
    undefined,
    null,
    "",
    " ",
    0,
    -1,
    1.5,
    1e300,
    true,
    [],
    ["a", 1],
    {},
    { results: [] },
    { a: { b: 1 } },
    "NaN",
    "not a date",
    "2026-13-45T99:99:99",
    "/Date(9223372036854775807)/",
    "/Date(-9223372036854775808)/",
    "/Date(253402300800000)/",
    "10000-01-01T00:00:00Z",
  ];
  const FIELDS = [
    ...["MessageGuid", "IntegrationFlowName", "IntegrationArtifact", "Id", "Name", "PackageId", "Status", "LogLevel"],
    ...["LogStart", "LogEnd", "Log", "Active", "Type", "Version", "DeployedBy", "DeployedOn", "LastErrorModelStepId"],
    ...["Alias", "Owner", "KeyType", "SubjectDN", "ValidNotAfter", "User", "ValidUntil"],
    ...["Application", "Size", "LastModified"],
  ];

  /** Puts a value into every field of one name in SAP's answers. */
  function oddAnswers() {
    let odd: { field: string; value: unknown } | undefined;
    const sap = globalThis.fetch;
    vi.stubGlobal("fetch", async (...request: Parameters<typeof fetch>) => {
      const response = await sap(...request);
      if (!odd || !response.headers.get("content-type")?.includes("json")) return response;
      const { field, value } = odd;
      const body = JSON.stringify(await response.json(), (key, entry: unknown) => (key === field ? value : entry));
      return new Response(body, { status: response.status, headers: { "content-type": "application/json" } });
    });
    return (field: string, value: unknown) => {
      odd = { field, value };
    };
  }

  it.each(CALLS)(
    "%s keeps to its schema (%j)",
    async (name, args) => {
      const schema = (await start(tenant)).get(name)!;
      const putInto = oddAnswers();
      const plain = await h!.client.callTool({ name, arguments: args });
      expect(plain.isError, textOf(plain)).toBe(false);
      for (const field of FIELDS) {
        for (const value of ODD) {
          putInto(field, value);
          const result = await h!.client.callTool({ name, arguments: args });
          const what = `${field}: ${JSON.stringify(value)}\n${textOf(result).slice(0, 300)}`;
          expect(result.isError, what).toBe(false);
          expect(problemsOf(schema, result.structuredContent), what).toBeUndefined();
        }
      }
    },
    60_000,
  );
});

describe("what the structured form says", () => {
  const source = { customer: "acme", tenant: "cpi.example.test" };
  const basis = { log_levels: ["INFO"], external_logging: "inactive" };
  const structured = async (name: string, args: Record<string, unknown> = {}) => {
    await start(tenant);
    const result = await h!.client.callTool({ name, arguments: args });
    expect(result.isError, textOf(result)).toBe(false);
    return result.structuredContent;
  };

  it("messages of a business key", async () => {
    const found = await structured("sap_cpi_find_messages_by_business_key", {
      key: "AGfailed",
      searchIn: "message_guid",
    });
    expect(found).toEqual({
      source,
      summary: { searched_in: "message_guid" },
      items: [
        {
          message_guid: "AGfailed",
          status: "FAILED",
          started_at: "2025-12-31T22:00:00.000Z",
          ended_at: "2025-12-31T22:00:01.000Z",
          duration_ms: 1000,
          untrusted: { integration_flow_id: "acme_orders" },
        },
      ],
      page: { truncated: false, returned: 1, total: 1 },
      basis: { external_logging: "inactive" },
    });
  });

  it("failures per integration flow", async () => {
    expect(await structured("sap_cpi_summarize_failures")).toEqual({
      source,
      summary: {
        window: { from: "2025-12-31T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z", hours: 24 },
        failed: 1,
        escalated: 0,
        retry: 1,
        all_messages: 3,
        failure_rate: 0.3333,
        analysed: 1,
        complete: true,
        integration_flows_with_failures: 1,
        integration_flows_affected: 1,
        older_unfinished: { retry: { messages: 0 } },
      },
      items: [
        {
          failed: 1,
          escalated: 0,
          retry: 1,
          first_failure_at: "2025-12-31T22:00:01.000Z",
          last_failure_at: "2025-12-31T22:00:01.000Z",
          last_message_guid: "AGfailed",
          errors: [
            {
              fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/) as string,
              fingerprint_format: "error-fingerprint/v2",
              status: "FAILED",
              message_guid: "AGfailed",
              at: "2025-12-31T22:00:01.000Z",
              messages: 1,
              untrusted: { error: "Connection refused" },
            },
            {
              fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/) as string,
              fingerprint_format: "error-fingerprint/v2",
              status: "RETRY",
              message_guid: "AGretry",
              at: "2025-12-31T23:00:01.000Z",
              messages: 1,
              untrusted: { error: "Timeout after 30 s" },
            },
          ],
          untrusted: { integration_flow_id: "acme_orders", package_id: "acme" },
        },
      ],
      page: { truncated: false, returned: 1, total: 1 },
      basis,
    });
  });

  it("the health of an integration flow", async () => {
    expect(await structured("sap_cpi_get_process_health", { integrationFlowId: "acme_orders" })).toEqual({
      source,
      item: {
        verdict: "degraded",
        deployment: {
          status: "STARTED",
          type: "INTEGRATION_FLOW",
          deployed_at: "2025-12-27T00:00:00.000Z",
          untrusted: { version: "1.0.7", deployed_by: "jo@acme.example" },
        },
        window: { from: "2025-12-31T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z", hours: 24 },
        messages: { completed: 1, failed: 1, retry: 1, escalated: 0, processing: 0, total: 3 },
        failure_rate: 0.3333,
        last_failure: {
          message_guid: "AGfailed",
          status: "FAILED",
          at: "2025-12-31T22:00:01.000Z",
          fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/) as string,
          fingerprint_format: "error-fingerprint/v2",
          untrusted: { error: "Connection refused" },
        },
        newest_error: {
          message_guid: "AGretry",
          status: "RETRY",
          at: "2025-12-31T23:00:01.000Z",
          completed_since: 0,
        },
        last_completed_at: "2025-12-31T21:00:01.000Z",
        errors_since_last_completed: 2,
        older_unfinished: { retry: { messages: 0 }, processing: { messages: 0 } },
        untrusted: { integration_flow_id: "acme_orders" },
      },
      basis,
    });
  });

  it("security material that expires", async () => {
    expect(await structured("sap_cpi_check_expiring_security_material")).toEqual({
      source,
      summary: {
        checked_at: "2026-01-01T00:00:00.000Z",
        within_days: 30,
        keystore_entries: 2,
        certificate_user_mappings: 1,
        expired: 1,
        expiring: 2,
      },
      items: [
        {
          kind: "keystore_entry",
          state: "expired",
          valid_until: "2025-12-31T00:00:00.000Z",
          days_left: -1,
          untrusted: { alias: "globex_old", type: "Certificate", owner: "Tenant Administrator" },
        },
        {
          kind: "certificate_user_mapping",
          state: "expiring",
          valid_until: "2026-01-03T00:00:00.000Z",
          days_left: 2,
          untrusted: { id: "7", user: "shop" },
        },
        {
          kind: "keystore_entry",
          state: "expiring",
          valid_until: "2026-01-10T00:00:00.000Z",
          days_left: 9,
          untrusted: {
            alias: "acme_tls",
            type: "Certificate",
            owner: "Tenant Administrator",
            key_type: "RSA",
            subject: "CN=acme",
          },
        },
      ],
      page: { truncated: false, returned: 3, total: 3 },
    });
  });

  it("files and entries of the access log", async () => {
    expect(await structured("sap_cpi_get_inbound_access_log")).toEqual({
      source,
      summary: { view: "files", untrusted: {} },
      items: [
        {
          last_modified_at: "2025-12-31T00:00:00.000Z",
          size_bytes: 2048,
          untrusted: { file_name: "http_access.log", application: "acme_node" },
        },
      ],
      page: { truncated: false, returned: 1, total: 1 },
    });
    await h!.close();
    const args = { fileName: "http_access.log", application: "acme_node", lines: 1 };
    expect(await structured("sap_cpi_get_inbound_access_log", args)).toEqual({
      source,
      summary: {
        view: "entries",
        lines_in_file: 2,
        last_modified_at: "2025-12-31T00:00:00.000Z",
        untrusted: { file_name: "http_access.log", application: "acme_node" },
      },
      items: [{ untrusted: { raw: "no access log line" } }],
      page: { truncated: true, returned: 1, total: 2 },
    });
    await h!.close();
    expect(await structured("sap_cpi_get_inbound_access_log", { ...args, contains: "orders" })).toMatchObject({
      items: [
        {
          at: "2025-12-31T09:00:00.000Z",
          status: 401,
          bytes: 12,
          untrusted: { client: "10.0.0.1", user: "shop", method: "POST", path: "/http/acme/orders" },
        },
      ],
      page: { truncated: false, returned: 1, total: 1 },
    });
  });
});
