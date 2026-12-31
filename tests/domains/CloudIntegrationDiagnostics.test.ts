/**
 * tests/domains/CloudIntegrationDiagnostics.test.ts
 *
 * The diagnostic tools of the Cloud Integration domain, driven through the MCP protocol: what they
 * ask SAP for, and the short results they return.
 */

import { gzipSync } from "node:zlib";
import { describe, it, expect, afterEach } from "vitest";
import {
  connectHarness,
  freezeNondeterminism,
  textOf,
  CHARACTERIZATION_ENV,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { runs, sapMessageLog } from "../support/sap-message-log.js";
import { epochMs } from "../../src/domains/CloudIntegration/tools/diagnostics-support.js";
import { parseAccessLogLine } from "../../src/domains/CloudIntegration/tools/diagnostics-tenant.js";

const DIAGNOSTIC_TOOLS = [
  "sap_cpi_find_messages_by_business_key",
  "sap_cpi_summarize_failures",
  "sap_cpi_get_process_health",
  "sap_cpi_check_expiring_security_material",
  "sap_cpi_get_inbound_access_log",
];

/** 2026-01-01T00:00:00Z, the instant `freezeNondeterminism` pins. */
const NOW = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const sapDate = (ms: number) => `/Date(${ms})/`;

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

const collection = (results: unknown[], count?: number) =>
  Response.json({ d: { results, ...(count === undefined ? {} : { __count: String(count) }) } });
const entity = (value: unknown) => Response.json({ d: value });
const text = (value: string) => new Response(value, { headers: { "content-type": "text/plain" } });
/** Whether a list or count request asks for messages in this status. */
const asksFor = (url: URL, status: string) => (url.searchParams.get("$filter") ?? "").includes(`Status eq '${status}'`);
const notFound = () =>
  Response.json({ error: { code: "Not Found", message: { lang: "en", value: "Not found" } } }, { status: 404 });

async function start(responder: StubResponder, env: Record<string, string> = {}) {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env });
  freezeNondeterminism();
  h.recorder.respondWith(responder);
  return h;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed tool output, asserted field by field
type Json = Record<string, any>;

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await h!.client.callTool({ name, arguments: args });
  const body = textOf(result);
  return { isError: result.isError === true, body, json: () => JSON.parse(body) as Json };
}

const apiCalls = () =>
  h!.recorder.calls
    .filter((c) => c.kind === "api")
    .map((c) => {
      const url = new URL(c.url);
      return { path: decodeURIComponent(url.pathname), query: url.searchParams, accept: c.accept };
    });

function message(overrides: Record<string, unknown> = {}) {
  return {
    MessageGuid: "AGc1",
    CorrelationId: "AGc1-corr",
    ApplicationMessageId: "PO-4711",
    IntegrationFlowName: "Orders_Inbound",
    IntegrationArtifact: { Id: "Orders_Inbound", Name: "Orders Inbound", PackageId: "Sales" },
    Status: "FAILED",
    CustomStatus: "FAILED",
    LogStart: sapDate(NOW - 2 * HOUR),
    LogEnd: sapDate(NOW - 2 * HOUR + 1500),
    Sender: "ERP",
    Receiver: null,
    ...overrides,
  };
}

describe("diagnostic tools: registration", () => {
  it("lists all five as read-only tools, also in the read-only profile", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_TOOL_PROFILE: "read-only" });
    const { tools } = await h.client.listTools();
    for (const name of DIAGNOSTIC_TOOLS) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.annotations?.destructiveHint).not.toBe(true);
      expect((tool?.inputSchema as { additionalProperties?: unknown }).additionalProperties).toBe(false);
    }
  });

  it("is not registered without the Cloud Integration URL", async () => {
    const { SAP_CPI_URL: _unused, ...env } = CHARACTERIZATION_ENV;
    h = await connectHarness(env);
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => DIAGNOSTIC_TOOLS.includes(n))).toEqual([]);
  });
});

describe("sap_cpi_find_messages_by_business_key", () => {
  it("searches the application message ID by default and returns short entries", async () => {
    await start(({ url }) =>
      url.pathname.endsWith("/MessageProcessingLogs")
        ? collection([message(), message({ MessageGuid: "AGc2" })], 7)
        : undefined,
    );
    const res = await call("sap_cpi_find_messages_by_business_key", { key: "PO-4711" });
    expect(res.isError).toBe(false);

    const [request] = apiCalls();
    expect(request?.path).toBe("/api/v1/MessageProcessingLogs");
    expect(request?.query.get("$filter")).toBe("ApplicationMessageId eq 'PO-4711'");
    expect(request?.query.get("$orderby")).toBe("LogStart desc");
    expect(request?.query.get("$top")).toBe("10");
    expect(request?.query.get("$inlinecount")).toBe("allpages");

    const json = res.json();
    expect(json).toMatchObject({ searchedIn: "application_message_id", key: "PO-4711", found: 7, complete: false });
    expect(json.messages).toHaveLength(2);
    expect(json.messages[0]).toEqual({
      messageGuid: "AGc1",
      integrationFlow: "Orders_Inbound",
      status: "FAILED",
      start: "2025-12-31T22:00:00.000Z",
      end: "2025-12-31T22:00:01.500Z",
      durationMs: 1500,
      applicationMessageId: "PO-4711",
      correlationId: "AGc1-corr",
      sender: "ERP",
    });
  });

  it("escapes the key and combines flow, status and time window", async () => {
    await start(() => collection([], 0));
    await call("sap_cpi_find_messages_by_business_key", {
      key: "O'Brien' or 1 eq 1",
      searchIn: "correlation_id",
      integrationFlowId: "Orders_Inbound",
      status: "FAILED",
      sinceHours: 24,
    });
    expect(apiCalls()[0]?.query.get("$filter")).toBe(
      "CorrelationId eq 'O''Brien'' or 1 eq 1' and IntegrationFlowName eq 'Orders_Inbound' and Status eq 'FAILED' and LogStart ge datetime'2025-12-31T00:00:00'",
    );
  });

  it("returns every match up to top, whatever SAP_MAX_RESULTS is", async () => {
    await start(
      () =>
        collection([message({ MessageGuid: "a" }), message({ MessageGuid: "b" }), message({ MessageGuid: "c" })], 3),
      {
        SAP_MAX_RESULTS: "1",
      },
    );
    const res = await call("sap_cpi_find_messages_by_business_key", { key: "PO-4711", searchIn: "message_guid" });
    expect(res.json()).toMatchObject({ found: 3, complete: true });
    expect(res.json().messages.map((m: { messageGuid: string }) => m.messageGuid)).toEqual(["a", "b", "c"]);
  });

  it.each([
    ["have no number", null],
    ["count their own entries only", String],
  ])("says how many messages match when SAP's lists %s", async (_, inlineCount) => {
    await start(sapMessageLog({ runs: runs(30, { orderNumber: "PO-4711" }), inlineCount }));
    for (const [top, complete] of [
      [20, false],
      [30, true],
      [50, true],
    ] as const) {
      const res = await call("sap_cpi_find_messages_by_business_key", { key: "PO-4711", top });
      expect(res.json()).toMatchObject({ found: 30, complete });
    }
  });

  it("searches a custom header property and returns the logs of the hits", async () => {
    await start(({ url }) =>
      url.pathname.endsWith("/MessageProcessingLogCustomHeaderProperties")
        ? collection([
            {
              Id: "1",
              Name: "OrderNo",
              Value: "4711",
              Log: message({ MessageGuid: "old", LogStart: sapDate(NOW - 50 * HOUR) }),
            },
            { Id: "2", Name: "OrderNo", Value: "4711", Log: message({ MessageGuid: "new", Status: "COMPLETED" }) },
            { Id: "3", Name: "OrderNo", Value: "4711", Log: null },
          ])
        : undefined,
    );
    const res = await call("sap_cpi_find_messages_by_business_key", {
      key: "4711",
      searchIn: "custom_header",
      headerName: "OrderNo",
    });
    const [request] = apiCalls();
    expect(request?.path).toBe("/api/v1/MessageProcessingLogCustomHeaderProperties");
    expect(request?.query.get("$filter")).toBe("Name eq 'OrderNo' and Value eq '4711'");
    expect(request?.query.get("$expand")).toBe("Log");
    const json = res.json();
    expect(json).toMatchObject({ searchedIn: "custom_header", headerName: "OrderNo", found: 2, complete: true });
    expect(json.messages.map((m: { messageGuid: string }) => m.messageGuid)).toEqual(["new", "old"]);
  });

  it("asks for the header name when the search is by custom header", async () => {
    await start(() => undefined);
    const res = await call("sap_cpi_find_messages_by_business_key", { key: "4711", searchIn: "custom_header" });
    expect(res.isError).toBe(true);
    expect(res.body).toContain("[INVALID_REQUEST]");
    expect(apiCalls()).toHaveLength(0);
  });
});

describe("sap_cpi_summarize_failures", () => {
  it("groups failures by integration flow with counts, times and the latest error text", async () => {
    const failures = [
      message({ MessageGuid: "o3", LogEnd: sapDate(NOW - 1 * HOUR) }),
      message({
        MessageGuid: "i1",
        IntegrationArtifact: { Id: "Invoices_Out", Name: "Invoices_Out", PackageId: "Finance" },
        LogEnd: sapDate(NOW - 2 * HOUR),
      }),
      message({ MessageGuid: "o2", LogEnd: sapDate(NOW - 3 * HOUR) }),
      message({ MessageGuid: "o1", LogEnd: sapDate(NOW - 5 * HOUR) }),
    ];
    await start(({ url }) => {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith("/MessageProcessingLogs/$count")) return text("40");
      if (path.endsWith("/MessageProcessingLogs")) {
        return asksFor(url, "FAILED") ? collection(failures, 4) : collection([], 0);
      }
      if (path.includes("('o3')/ErrorInformation/$value")) {
        return text(
          `HTTP 500 calling https://erp.example.test/orders?sap-client=100&token=abc123 : ${"x".repeat(900)}`,
        );
      }
      if (path.includes("('i1')/ErrorInformation/$value")) return notFound();
      return undefined;
    });
    const res = await call("sap_cpi_summarize_failures", {});
    expect(res.isError).toBe(false);

    const calls = apiCalls();
    expect(calls[0]?.query.get("$filter")).toBe("Status eq 'FAILED' and LogStart ge datetime'2025-12-31T00:00:00'");
    expect(calls[0]?.query.get("$orderby")).toBe("LogEnd desc");
    expect(calls.find((c) => c.path.endsWith("/$count"))?.query.get("$filter")).toBe(
      "LogStart ge datetime'2025-12-31T00:00:00'",
    );
    // Counts and error texts are plain text: the requests say so, or an OData service may answer 406.
    const plainText = calls.filter((c) => c.path.endsWith("/$count") || c.path.endsWith("/$value"));
    expect(plainText).toHaveLength(5);
    for (const c of plainText) expect(c.accept).toMatch(/^text\/plain,/);
    expect(calls[0]?.accept).toBe("application/json");

    const json = res.json();
    expect(json).toMatchObject({
      window: { from: "2025-12-31T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z", hours: 24 },
      failed: 4,
      allMessages: 40,
      failureRate: 0.1,
      analysed: 4,
      complete: true,
      integrationFlowsWithFailures: 2,
    });
    expect(json.byIntegrationFlow).toHaveLength(2);
    expect(json.byIntegrationFlow[0]).toMatchObject({
      integrationFlow: "Orders_Inbound",
      name: "Orders Inbound",
      packageId: "Sales",
      failed: 3,
      firstFailure: "2025-12-31T19:00:00.000Z",
      lastFailure: "2025-12-31T23:00:00.000Z",
      lastMessageGuid: "o3",
    });
    // The error text is shortened and the query string, which can carry credentials, is masked.
    const error = json.byIntegrationFlow[0].lastError as string;
    expect(error).toContain("https://erp.example.test/orders?…");
    expect(error).not.toContain("abc123");
    expect(error).toContain("characters left out]");
    expect(error.length).toBeLessThan(850);
    expect(json.byIntegrationFlow[1]).toEqual({
      integrationFlow: "Invoices_Out",
      packageId: "Finance",
      failed: 1,
      firstFailure: "2025-12-31T22:00:00.000Z",
      lastFailure: "2025-12-31T22:00:00.000Z",
      lastMessageGuid: "i1",
    });
  });

  it.each([
    ["one flow with few messages", 60, { integrationFlowId: "Orders_Inbound" }],
    ["one flow with many messages", 300, { integrationFlowId: "Orders_Inbound" }],
    ["all flows", 60, {}],
  ])("analyses no more than maxMessages, and says that there are more: %s", async (_name, count, args) => {
    const flow = "Orders_Inbound";
    await start(sapMessageLog({ runs: [...runs(count, { status: "FAILED", flow }), ...runs(count, { flow })] }));
    const res = await call("sap_cpi_summarize_failures", { ...args, maxMessages: 50, errorSamples: 0 });
    expect(res.json()).toMatchObject({ failed: count, analysed: 50, complete: false, failureRate: 0.5 });
    expect(res.json().byIntegrationFlow[0]).toMatchObject({ failed: 50, lastMessageGuid: "FAILED0" });
  });

  it.each([{}, { integrationFlowId: "Orders_Inbound" }])("is complete with exactly maxMessages: %j", async (args) => {
    const flow = "Orders_Inbound";
    await start(sapMessageLog({ runs: [...runs(50, { status: "FAILED", flow }), ...runs(200, { flow })] }));
    const res = await call("sap_cpi_summarize_failures", { ...args, maxMessages: 50, errorSamples: 0 });
    expect(res.json()).toMatchObject({ failed: 50, analysed: 50, complete: true });
  });

  it("doesn't take the number of a full list for all failures there are", async () => {
    const flow = "Orders_Inbound";
    const log = { runs: [...runs(500, { status: "FAILED", flow }), ...runs(500, { flow })] };
    // A tenant that counts the entries of the list alone, as SAP's API definition can be read.
    await start(sapMessageLog({ ...log, inlineCount: String }));
    for (const args of [{}, { integrationFlowId: flow }]) {
      const res = await call("sap_cpi_summarize_failures", { ...args, errorSamples: 0 });
      expect(res.json()).toMatchObject({ failed: 500, analysed: 200, complete: false, failureRate: 0.5 });
    }
  });

  it("reads failures up to maxMessages with one request, and says when the analysis is partial", async () => {
    const flow = "Orders_Inbound";
    await start(sapMessageLog({ runs: [...runs(500, { status: "FAILED", flow }), ...runs(500, { flow })] }));
    const res = await call("sap_cpi_summarize_failures", {
      maxMessages: 250,
      errorSamples: 0,
      integrationFlowId: flow,
    });
    const failed = apiCalls().filter(({ query }) => (query.get("$filter") ?? "").startsWith("Status eq 'FAILED'"));
    expect(failed.map(({ query }) => [query.get("$top"), query.get("$skip")])).toEqual([["250", null]]);
    expect(res.json()).toMatchObject({ failed: 500, analysed: 250, complete: false, failureRate: 0.5 });
    expect(res.json().byIntegrationFlow[0]).toMatchObject({ failed: 250, lastMessageGuid: "FAILED0" });
    expect(apiCalls().some((c) => c.path.includes("ErrorInformation"))).toBe(false);
  });

  it("reports no failures as an empty summary", async () => {
    await start(({ url }) => (url.pathname.endsWith("/$count") ? text("12") : collection([], 0)));
    const res = await call("sap_cpi_summarize_failures", { sinceHours: 1 });
    expect(res.json()).toMatchObject({
      failed: 0,
      allMessages: 12,
      failureRate: 0,
      complete: true,
      byIntegrationFlow: [],
    });
  });
});

describe("sap_cpi_get_process_health", () => {
  function tenant(options: {
    deployed?: Record<string, unknown> | null;
    counts?: Record<string, number>;
  }): StubResponder {
    const log = sapMessageLog({
      runs: Object.entries(options.counts ?? {}).flatMap(([status, count]) =>
        runs(count, {
          status,
          flow: "Orders_Inbound",
          orderNumber: "PO-4711",
          error: "Mapping failed: field Amount is missing",
        }),
      ),
    });
    return ({ method, url }) => {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith("/IntegrationRuntimeArtifacts('Orders_Inbound')")) {
        return options.deployed ? entity(options.deployed) : notFound();
      }
      if (path.endsWith("/IntegrationRuntimeArtifacts('Orders_Inbound')/ErrorInformation/$value")) {
        return Response.json({ message: { subsystemName: "CONTENT_DEPLOY", messageText: "Bundle did not start" } });
      }
      return log({ method, url });
    };
  }
  const started = {
    Id: "Orders_Inbound",
    Version: "1.0.4",
    Type: "INTEGRATION_FLOW",
    Status: "STARTED",
    DeployedBy: "ops",
    DeployedOn: sapDate(NOW - 30 * DAY),
  };

  it("reports a healthy flow with its counts", async () => {
    await start(tenant({ deployed: started, counts: { COMPLETED: 120 } }));
    const res = await call("sap_cpi_get_process_health", { integrationFlowId: "Orders_Inbound" });
    expect(res.json()).toEqual({
      integrationFlow: "Orders_Inbound",
      verdict: "healthy",
      deployment: {
        status: "STARTED",
        version: "1.0.4",
        type: "INTEGRATION_FLOW",
        deployedBy: "ops",
        deployedOn: "2025-12-02T00:00:00.000Z",
      },
      window: { from: "2025-12-31T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z", hours: 24 },
      messages: { completed: 120, failed: 0, retry: 0, escalated: 0, processing: 0, total: 120 },
      failureRate: 0,
      lastCompleted: "2025-12-31T23:00:01.000Z",
      olderUnfinished: { retry: { messages: 0 }, processing: { messages: 0 } },
      basis: { externalLogging: "inactive" },
    });
    const OLDER = "IntegrationFlowName eq 'Orders_Inbound' and LogStart lt datetime'2025-12-31T00:00:00'";
    const older = ["RETRY", "PROCESSING"].map((status) => `Status eq '${status}' and ${OLDER}`);
    const FLOW = "IntegrationFlowName eq 'Orders_Inbound' and LogStart ge datetime'2025-12-31T00:00:00'";
    const lists = () => apiCalls().filter((c) => c.path.endsWith("/MessageProcessingLogs"));
    expect(lists().map((c) => c.query.get("$filter"))).toEqual([FLOW, ...older]);

    // With more messages than one list holds, SAP is asked for each status. The older ones come last.
    await h!.close();
    await start(tenant({ deployed: started, counts: { COMPLETED: 1200 } }));
    const busy = await call("sap_cpi_get_process_health", { integrationFlowId: "Orders_Inbound" });
    expect(busy.json()).toMatchObject({ verdict: "healthy", messages: { completed: 1200, failed: 0, total: 1200 } });
    const each = ["COMPLETED", "FAILED", "ESCALATED", "RETRY", "PROCESSING"];
    expect(lists().map((c) => [c.query.get("$filter"), c.query.get("$inlinecount")])).toEqual(
      [FLOW, ...each.map((status) => `Status eq '${status}' and ${FLOW}`), ...older].map((filter) => [
        filter,
        "allpages",
      ]),
    );
  });

  it("reports messages in other statuses and counts them in the total", async () => {
    await start(tenant({ deployed: started, counts: { COMPLETED: 6, FAILED: 2, CANCELLED: 2 } }));
    const json = (await call("sap_cpi_get_process_health", { integrationFlowId: "Orders_Inbound" })).json();
    expect(json.messages).toEqual({
      completed: 6,
      failed: 2,
      retry: 0,
      escalated: 0,
      processing: 0,
      other: 2,
      cancelled: 2,
      discarded: 0,
      abandoned: 0,
      total: 10,
    });
    expect(json.failureRate).toBe(0.2);
  });

  it("reports a degraded flow with its latest failure and error text", async () => {
    await start(tenant({ deployed: started, counts: { COMPLETED: 95, FAILED: 5 } }));
    const json = (await call("sap_cpi_get_process_health", { integrationFlowId: "Orders_Inbound" })).json();
    expect(json).toMatchObject({
      verdict: "degraded",
      failureRate: 0.05,
      lastFailure: {
        messageGuid: "FAILED0",
        applicationMessageId: "PO-4711",
        error: "Mapping failed: field Amount is missing",
      },
    });
  });

  it("reports failing when half of the messages fail", async () => {
    await start(tenant({ deployed: started, counts: { COMPLETED: 2, FAILED: 2 } }));
    const json = (
      await call("sap_cpi_get_process_health", { integrationFlowId: "Orders_Inbound", sinceHours: 2 })
    ).json();
    expect(json).toMatchObject({ verdict: "failing", failureRate: 0.5, window: { hours: 2 } });
  });

  it("reports failing with the deployment error when the flow did not start", async () => {
    await start(tenant({ deployed: { ...started, Status: "ERROR" }, counts: {} }));
    const json = (await call("sap_cpi_get_process_health", { integrationFlowId: "Orders_Inbound" })).json();
    expect(json.verdict).toBe("failing");
    expect(json.deployment.status).toBe("ERROR");
    expect(json.deployment.error).toContain("Bundle did not start");
  });

  it("reports not_deployed when SAP does not know the runtime artifact", async () => {
    await start(tenant({ deployed: null, counts: { COMPLETED: 3 } }));
    const res = await call("sap_cpi_get_process_health", { integrationFlowId: "Orders_Inbound" });
    expect(res.isError).toBe(false);
    expect(res.json()).toMatchObject({
      verdict: "not_deployed",
      deployment: { status: "NOT_DEPLOYED" },
      messages: { total: 3 },
    });
  });

  it("passes on an error that is not 'not found'", async () => {
    await start(() => Response.json({ error: { message: { value: "Forbidden" } } }, { status: 403 }));
    const res = await call("sap_cpi_get_process_health", { integrationFlowId: "Orders_Inbound" });
    expect(res.isError).toBe(true);
    expect(res.body).toContain("403");
  });
});

describe("sap_cpi_check_expiring_security_material", () => {
  const keystore = [
    {
      Alias: "expired_cert",
      Type: "Certificate",
      Owner: "Tenant Administrator",
      KeyType: "RSA",
      SubjectDN: "CN=old.example.test",
      ValidNotAfter: sapDate(NOW - 3 * DAY),
    },
    {
      Alias: "soon_keypair",
      Type: "Key Pair",
      Owner: "Tenant Administrator",
      KeyType: "RSA",
      SubjectDN: "CN=soon.example.test",
      ValidNotAfter: sapDate(NOW + 10 * DAY + HOUR),
    },
    {
      Alias: "later_cert",
      Type: "Certificate",
      Owner: "SAP",
      KeyType: "RSA",
      SubjectDN: "CN=later.example.test",
      ValidNotAfter: sapDate(NOW + 200 * DAY),
    },
    { Alias: "no_date", Type: "Certificate", Owner: "SAP" },
  ];

  it("lists expired and expiring entries, soonest first, without key material", async () => {
    await start(({ url }) => {
      if (url.pathname.endsWith("/KeystoreEntries")) return collection(keystore);
      if (url.pathname.endsWith("/CertificateUserMappings")) {
        return collection([
          { Id: "map1", User: "partner_a", Certificate: "MIIC-certificate-bytes", ValidUntil: String(NOW + 5 * DAY) },
          { Id: "map2", User: "partner_b", Certificate: "MIIC-certificate-bytes", ValidUntil: NOW + 400 * DAY },
        ]);
      }
      return undefined;
    });
    const res = await call("sap_cpi_check_expiring_security_material", {});
    const json = res.json();
    expect(json).toMatchObject({
      checkedAt: "2026-01-01T00:00:00.000Z",
      withinDays: 30,
      summary: { keystoreEntries: 4, certificateUserMappings: 2, expired: 1, expiring: 2 },
    });
    expect(json.findings).toEqual([
      {
        kind: "keystore_entry",
        alias: "expired_cert",
        type: "Certificate",
        owner: "Tenant Administrator",
        keyType: "RSA",
        subject: "CN=old.example.test",
        validUntil: "2025-12-29T00:00:00.000Z",
        daysLeft: -3,
        state: "expired",
      },
      {
        kind: "certificate_user_mapping",
        id: "map1",
        user: "partner_a",
        validUntil: "2026-01-06T00:00:00.000Z",
        daysLeft: 5,
        state: "expiring",
      },
      {
        kind: "keystore_entry",
        alias: "soon_keypair",
        type: "Key Pair",
        owner: "Tenant Administrator",
        keyType: "RSA",
        subject: "CN=soon.example.test",
        validUntil: "2026-01-11T01:00:00.000Z",
        daysLeft: 10,
        state: "expiring",
      },
    ]);
    expect(res.body).not.toContain("MIIC-certificate-bytes");
  });

  it("widens the window with withinDays and reads the whole keystore, whatever SAP_MAX_RESULTS is", async () => {
    await start(({ url }) => (url.pathname.endsWith("/KeystoreEntries") ? collection(keystore) : collection([])), {
      SAP_MAX_RESULTS: "1",
    });
    const json = (await call("sap_cpi_check_expiring_security_material", { withinDays: 365 })).json();
    expect(json.summary).toMatchObject({ keystoreEntries: 4, expired: 1, expiring: 2 });
    expect(json.findings.map((f: { alias: string }) => f.alias)).toEqual([
      "expired_cert",
      "soon_keypair",
      "later_cert",
    ]);
  });

  it("reports tenants without certificate-to-user mappings instead of failing", async () => {
    await start(({ url }) => (url.pathname.endsWith("/KeystoreEntries") ? collection([]) : notFound()));
    const res = await call("sap_cpi_check_expiring_security_material", {});
    expect(res.isError).toBe(false);
    expect(res.json().summary).toEqual({
      keystoreEntries: 0,
      certificateUserMappings: "not available on this tenant",
      expired: 0,
      expiring: 0,
    });
  });
});

describe("sap_cpi_get_inbound_access_log", () => {
  const LOG = [
    '10.0.0.1 - - [31/Dec/2025:23:10:00 +0000] "GET /http/orders?api_key=top-secret-key HTTP/1.1" 200 512',
    '10.0.0.2 - partner_a [31/Dec/2025:23:11:00 +0000] "POST /cxf/invoices HTTP/1.1" 401 -',
    '10.0.0.3 - - [31/Dec/2025:23:12:00 +0000] "POST /http/orders HTTP/1.1" 403 87',
    "a line in another format with ?secret=value",
    '10.0.0.4 - - [31/Dec/2025:23:13:00 +0000] "GET /http/health HTTP/1.1" 200 2',
  ].join("\n");
  const FILE = "http_access_abc_2025-12-31.log";
  const key = `(Name='${FILE}',Application='it-rt')`;

  function tenant(logFileType = "http", body: Uint8Array = gzipSync(LOG)): StubResponder {
    return ({ url }) => {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith(`/LogFiles${key}/$value`)) {
        return new Response(body, { headers: { "content-type": "application/gzip" } });
      }
      if (path.endsWith(`/LogFiles${key}`)) {
        return entity({
          Name: FILE,
          Application: "it-rt",
          LogFileType: logFileType,
          LastModified: sapDate(NOW - HOUR),
          Size: "2048",
        });
      }
      if (path.endsWith("/LogFiles")) {
        return collection([
          {
            Name: "http_access_abc_2025-12-30.log",
            Application: "it-rt",
            LogFileType: "http",
            LastModified: sapDate(NOW - 25 * HOUR),
            Size: "4096",
          },
          { Name: FILE, Application: "it-rt", LogFileType: "http", LastModified: sapDate(NOW - HOUR), Size: "2048" },
        ]);
      }
      return undefined;
    };
  }

  it("lists the HTTP access log files, newest first", async () => {
    await start(tenant());
    const res = await call("sap_cpi_get_inbound_access_log", {});
    expect(apiCalls()[0]?.query.get("$filter")).toBe("LogFileType eq 'http'");
    expect(res.json()).toEqual({
      logFiles: 2,
      files: [
        { fileName: FILE, application: "it-rt", lastModified: "2025-12-31T23:00:00.000Z", sizeBytes: 2048 },
        {
          fileName: "http_access_abc_2025-12-30.log",
          application: "it-rt",
          lastModified: "2025-12-30T23:00:00.000Z",
          sizeBytes: 4096,
        },
      ],
      complete: true,
    });
  });

  it("returns failed calls as short entries with query strings masked", async () => {
    await start(tenant());
    const res = await call("sap_cpi_get_inbound_access_log", { fileName: FILE, application: "it-rt", minStatus: 400 });
    expect(res.json()).toEqual({
      fileName: FILE,
      application: "it-rt",
      lastModified: "2025-12-31T23:00:00.000Z",
      linesInFile: 5,
      matched: 2,
      entries: [
        {
          time: "31/Dec/2025:23:11:00 +0000",
          client: "10.0.0.2",
          user: "partner_a",
          method: "POST",
          path: "/cxf/invoices",
          status: 401,
        },
        {
          time: "31/Dec/2025:23:12:00 +0000",
          client: "10.0.0.3",
          method: "POST",
          path: "/http/orders",
          status: 403,
          bytes: 87,
        },
      ],
      basis: {
        notes: [
          "1 line has a format that this tool can't read a status from, so minStatus left it out. Call the tool without minStatus to see it.",
        ],
      },
    });
  });

  it("returns the latest lines, masks query strings and keeps lines in another format", async () => {
    await start(tenant("http", new TextEncoder().encode(LOG)));
    const res = await call("sap_cpi_get_inbound_access_log", { fileName: FILE, application: "it-rt", lines: 4 });
    const json = res.json();
    expect(json.matched).toBe(5);
    expect(json.entries).toHaveLength(4);
    expect(json.entries[0]).toMatchObject({ status: 401 });
    expect(json.entries[2]).toEqual({ raw: "a line in another format with ?…" });
    expect(res.body).not.toContain("secret=value");

    const filtered = await call("sap_cpi_get_inbound_access_log", {
      fileName: FILE,
      application: "it-rt",
      contains: "/HTTP/ORDERS",
    });
    expect(filtered.json().matched).toBe(2);
    expect(filtered.json().entries[0].path).toBe("/http/orders?…");
    expect(filtered.body).not.toContain("top-secret-key");
  });

  it("refuses a log file that is not an HTTP access log and does not download it", async () => {
    await start(tenant("trace"));
    const res = await call("sap_cpi_get_inbound_access_log", { fileName: FILE, application: "it-rt" });
    expect(res.isError).toBe(true);
    expect(res.body).toContain("[INVALID_REQUEST]");
    expect(apiCalls().some((c) => c.path.endsWith("/$value"))).toBe(false);
  });

  it("asks for the application together with the file name", async () => {
    await start(tenant());
    const res = await call("sap_cpi_get_inbound_access_log", { fileName: FILE });
    expect(res.isError).toBe(true);
    expect(res.body).toContain("application is required");
    expect(apiCalls()).toHaveLength(0);
  });

  it.each([404, 501])("says what to check instead when SAP answers %i to the list", async (status) => {
    await start(() => Response.json({ error: { message: { value: "Resource not found" } } }, { status }));
    const res = await call("sap_cpi_get_inbound_access_log", {});
    expect(res.isError).toBe(true);
    expect(res.body).toMatch(/^\[NOT_AVAILABLE\] This tenant offers no log files/);
    for (const hint of ["System Log Files", "sender adapter", "ESBMessaging.send"]) expect(res.body).toContain(hint);
  });

  it("doesn't take an empty list for an empty log", async () => {
    await start(({ url }) => (url.pathname.endsWith("/LogFiles") ? collection([]) : undefined));
    const res = await call("sap_cpi_get_inbound_access_log", {});
    expect(res.isError).toBe(false);
    expect(res.json()).toMatchObject({ logFiles: 0, files: [], complete: true });
    expect(res.json().basis.notes).toEqual([expect.stringContaining("System Log Files")]);
  });

  it("reports a log file that doesn't exist as not found", async () => {
    await start(() => notFound());
    const res = await call("sap_cpi_get_inbound_access_log", { fileName: "gone.log", application: "it-rt" });
    expect(res.body).toMatch(/^\[UPSTREAM_NOT_FOUND\] /);
  });

  it("refuses an archive it can't read instead of returning garbage", async () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00, 0x08, 0x00, 0x41, 0x42]);
    await start(tenant("http", zip));
    const res = await call("sap_cpi_get_inbound_access_log", { fileName: FILE, application: "it-rt" });
    expect(res.isError).toBe(true);
    expect(res.body).toMatch(/^\[UPSTREAM_INVALID_RESPONSE\] SAP sent the log file in a format/);
  });

  it("is available while payload access is off", async () => {
    await start(tenant(), { MCP_ALLOW_PAYLOAD_ACCESS: "false" });
    const res = await call("sap_cpi_get_inbound_access_log", { fileName: FILE, application: "it-rt", minStatus: 403 });
    expect(res.isError).toBe(false);
    expect(res.json().matched).toBe(1);
  });
});

describe("diagnostic helpers", () => {
  it("reads SAP's date formats as epoch milliseconds", () => {
    expect(epochMs("/Date(1522069440003)/")).toBe(1522069440003);
    expect(epochMs("/Date(1522069440003+0000)/")).toBe(1522069440003);
    expect(epochMs("1522069440003")).toBe(1522069440003);
    expect(epochMs(1522069440003)).toBe(1522069440003);
    expect(epochMs("2026-01-01T00:00:00")).toBe(NOW);
    expect(epochMs("2026-01-01T01:00:00+01:00")).toBe(NOW);
    expect(epochMs("2026-01-01T00:00:00.000Z")).toBe(NOW);
    for (const value of [undefined, null, "", "not a date", {}, Number.NaN]) expect(epochMs(value)).toBeUndefined();
  });

  it("parses common log format and falls back to the shortened line", () => {
    expect(
      parseAccessLogLine('1.2.3.4 - bob [01/Jan/2026:00:00:00 +0000] "PUT /a/b?x=1&y=2 HTTP/2.0" 204 0 "ref" "agent"'),
    ).toEqual({
      time: "01/Jan/2026:00:00:00 +0000",
      client: "1.2.3.4",
      user: "bob",
      method: "PUT",
      path: "/a/b?…",
      status: 204,
      bytes: 0,
    });
    const long = parseAccessLogLine(`not an access line ${"y".repeat(800)}`);
    expect(long.raw).toContain("[truncated");
    expect(long.status).toBeUndefined();
  });
});
