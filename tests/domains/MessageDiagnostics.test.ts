/**
 * tests/domains/MessageDiagnostics.test.ts
 *
 * What the message diagnostics claim, and what they rest it on. SAP's log doesn't hold every message
 * on every tenant, so silence is no proof of health and a log of errors is no proof of failure.
 */

import { vi, describe, it, expect, afterEach } from "vitest";
import {
  connectHarness,
  freezeNondeterminism,
  textOf,
  CHARACTERIZATION_ENV,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { NOW, sapError, sapMessageLog, type MessageLogOptions, type Run } from "../support/sap-message-log.js";
import { errorExcerpt, errorFingerprint } from "../../src/domains/CloudIntegration/tools/message-errors.js";
import { platformOf } from "../../src/domains/CloudIntegration/shared.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- parsed tool output, asserted field by field
type Json = Record<string, any>;

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function tenant(options: MessageLogOptions, env: Record<string, string> = {}) {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env });
  freezeNondeterminism();
  h.recorder.respondWith(sapMessageLog(options));
}

async function call(name: string, args: Record<string, unknown> = {}) {
  const result = await h!.client.callTool({ name, arguments: args });
  const body = textOf(result);
  return { isError: result.isError === true, body, json: () => JSON.parse(body) as Json };
}

const health = async (args: Record<string, unknown> = {}) =>
  (await call("sap_cpi_get_process_health", { integrationFlowId: "acme_orders", ...args })).json();
const summary = async (args: Record<string, unknown> = {}) => (await call("sap_cpi_summarize_failures", args)).json();

const requests = (part = "") =>
  h!.recorder.calls
    .filter((c) => c.kind === "api")
    .map((c) => new URL(c.url))
    .filter((url) => decodeURIComponent(url.pathname).includes(part));
const filters = (part: string) => requests(part).map((url) => url.searchParams.get("$filter"));

const runs = (count: number, run: Omit<Run, "guid"> = {}, prefix = run.status ?? "ok"): Run[] =>
  Array.from({ length: count }, (_, i) => ({ guid: `${prefix}${i}`, hoursAgo: 1 + i / 1000, ...run }));

/** 2 of 100 messages failed. */
const MOSTLY_FINE = [...runs(98), ...runs(2, { status: "FAILED", error: "Connection refused" })];

describe("no claim that the log doesn't carry", () => {
  /** Each tenant works or can't be judged. None of them may be called healthy or failing for how it logs. */
  const tenants: Array<[string, MessageLogOptions, Json]> = [
    ["is silent", {}, { verdict: "no_messages", failureRate: null }],
    ["logs nothing (NONE)", { runs: MOSTLY_FINE, logLevel: "NONE" }, { verdict: "no_messages", failureRate: null }],
    ["logs errors only", { runs: MOSTLY_FINE, logLevel: "ERROR" }, { verdict: "degraded", failureRate: null }],
    [
      "logs errors only, and nothing failed",
      { runs: runs(98), logLevel: "ERROR" },
      { verdict: "no_messages", failureRate: null },
    ],
    [
      "logs outside SAP",
      { runs: MOSTLY_FINE, logLevel: "NONE", externalLogging: true },
      { verdict: "no_messages", failureRate: null },
    ],
    [
      "logs errors here and everything outside SAP",
      { runs: MOSTLY_FINE, logLevel: "ERROR", externalLogging: true },
      { verdict: "degraded", failureRate: null },
    ],
    [
      "names no log level and shows errors only",
      { runs: runs(2, { status: "FAILED" }), logLevel: null },
      { verdict: "degraded", failureRate: null },
    ],
  ];

  it.each(tenants)("a tenant that %s", async (_name, options, expected) => {
    await tenant(options);
    const report = await health();
    expect(report).toMatchObject(expected);
    expect(report.basis.notes.length).toBeGreaterThan(0);

    const failures = await summary();
    expect(failures.failureRate).toBeNull();
    expect(failures.basis.notes.length).toBeGreaterThan(0);
  });

  it("gives the rate where the log carries it", async () => {
    await tenant({ runs: MOSTLY_FINE });
    expect(await health()).toMatchObject({
      verdict: "degraded",
      failureRate: 0.02,
      basis: { logLevels: ["INFO"], externalLogging: "inactive" },
    });
    expect(await summary()).toMatchObject({ failureRate: 0.02, basis: { logLevels: ["INFO"] } });
  });

  it("gives the rate without a log level when the log also holds messages that succeeded", async () => {
    await tenant({ runs: [...runs(1), ...runs(3, { status: "FAILED" })], logLevel: null });
    expect(await health()).toMatchObject({ verdict: "failing", failureRate: 0.75 });
  });

  it("gives no rate when only a part of the messages was logged at level ERROR", async () => {
    await tenant({ runs: [...runs(5), ...runs(3, { status: "FAILED", level: "ERROR" })] });
    const report = await health();
    expect(report).toMatchObject({ verdict: "degraded", failureRate: null, basis: { logLevels: ["ERROR"] } });
    expect(report.basis.notes[0]).toContain("SAP keeps failed messages only");
  });

  it("explains silence", async () => {
    await tenant({});
    for (const { basis } of [await health(), await summary()]) {
      expect(basis.notes[0]).toMatch(/holds no message .* NONE .* ERROR .* External Logging/);
    }
    const args = { key: "AGabc", searchIn: "message_guid" };
    const search = (await call("sap_cpi_find_messages_by_business_key", args)).json();
    expect(search).toMatchObject({ found: 0, messages: [], complete: true });
    expect(search.basis.notes[0]).toContain("Either none ran, or it wasn't logged");
  });

  it("reports a count that is no number as an error, not as 0", async () => {
    await tenant({});
    h!.recorder.respondWith(({ url }) =>
      url.pathname.endsWith("/$count") ? new Response("<html>login</html>", { status: 200 }) : undefined,
    );
    const result = await call("sap_cpi_get_process_health", { integrationFlowId: "acme_orders" });
    expect(result.isError).toBe(true);
    expect(result.body).toMatch(/^\[UPSTREAM_INVALID_RESPONSE\] /);
  });

  it("says when the window reaches back further than SAP keeps messages", async () => {
    await tenant({ runs: MOSTLY_FINE });
    expect((await health({ sinceHours: 720 })).basis.notes).toBeUndefined();
    expect((await health({ from: "2025-11-01T00:00:00Z" })).basis.notes).toEqual([
      expect.stringContaining("30 days by default"),
    ]);
  });
});

describe("messages in RETRY", () => {
  const RETRYING = [...runs(97), ...runs(3, { status: "RETRY", error: "Connection refused by erp.example.test" })];

  it("make a flow at least degraded, with the error that is retried", async () => {
    await tenant({ runs: RETRYING });
    expect(await health()).toMatchObject({
      verdict: "degraded",
      failureRate: 0,
      messages: { completed: 97, failed: 0, retry: 3 },
      lastFailure: { messageGuid: "RETRY0", status: "RETRY", error: "Connection refused by erp.example.test" },
    });
  });

  it("are part of the summary, and failed keeps its meaning", async () => {
    await tenant({
      runs: [
        ...RETRYING,
        ...runs(1, { status: "ESCALATED", flow: "acme_invoices", error: "Escalated" }),
        ...runs(1, { status: "FAILED", flow: "acme_invoices", error: "Failed", hoursAgo: 3 }),
      ],
    });
    const report = await summary();
    expect(report).toMatchObject({
      failed: 1,
      escalated: 1,
      retry: 3,
      analysed: 1,
      complete: true,
      integrationFlowsWithFailures: 1,
      integrationFlowsAffected: 2,
    });
    expect(report.byIntegrationFlow[0]).toEqual({
      integrationFlow: "acme_orders",
      packageId: "acme",
      failed: 0,
      retry: 3,
      errors: [
        {
          fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/),
          status: "RETRY",
          messageGuid: "RETRY0",
          at: "2025-12-31T23:00:01.000Z",
          messages: 3,
          error: "Connection refused by erp.example.test",
        },
      ],
    });
    // The newer message was escalated; the fields of 3.0 still describe the failed one.
    expect(report.byIntegrationFlow[1]).toMatchObject({
      integrationFlow: "acme_invoices",
      failed: 1,
      escalated: 1,
      lastFailure: "2025-12-31T21:00:01.000Z",
      lastMessageGuid: "FAILED0",
      lastError: "Failed",
    });
    expect(report.byIntegrationFlow[1].errors.map((e: Json) => e.error)).toEqual(["Failed", "Escalated"]);
  });
});

describe("External Logging", () => {
  const STATUS = "/ExternalLoggingActivationStatus(";

  it("is named in the basis of every message tool", async () => {
    await tenant({ runs: MOSTLY_FINE, externalLogging: true });
    const search = await call("sap_cpi_find_messages_by_business_key", {
      key: "4711",
      searchIn: "custom_header",
      headerName: "order_number",
    });
    for (const { basis } of [await health(), await summary(), search.json()]) {
      expect(basis.externalLogging).toBe("active");
      expect(basis.notes.join(" ")).toContain("this log may be incomplete");
    }
  });

  it("is asked for once in ten minutes, with the name of the tenant from its host", async () => {
    await tenant({ runs: MOSTLY_FINE });
    await health();
    await summary();
    expect(requests(STATUS).map((url) => decodeURIComponent(url.pathname))).toEqual([
      "/api/v1/ExternalLoggingActivationStatus('cpi')",
    ]);
    vi.setSystemTime(NOW + 10 * 60_000 - 1);
    await health();
    expect(requests(STATUS)).toHaveLength(1);
    vi.setSystemTime(NOW + 10 * 60_000);
    await health();
    expect(requests(STATUS)).toHaveLength(2);
  });

  it.each([
    ["not_available", 404, 1],
    ["not_available", 501, 1],
    // The role is missing: SAP refuses until somebody grants it.
    ["unknown", 403, 1],
    // A request that failed says nothing about the next one.
    ["unknown", 400, 2],
  ])("is %s when SAP answers %i, and the diagnosis goes on", async (state, status, asked) => {
    await tenant({ runs: MOSTLY_FINE, externalLogging: () => sapError(status) });
    for (const report of [await health(), await health()]) {
      expect(report).toMatchObject({ verdict: "degraded", basis: { externalLogging: state } });
    }
    expect(requests(STATUS)).toHaveLength(asked);
  });

  it("is unknown when SAP's answer has another form", async () => {
    await tenant({ runs: MOSTLY_FINE, externalLogging: () => Response.json({ d: { results: [] } }) });
    expect((await health()).basis).toEqual({ logLevels: ["INFO"], externalLogging: "unknown" });
  });

  it("is not asked for on Neo, where SAP doesn't offer it", async () => {
    await tenant({ runs: MOSTLY_FINE }, { SAP_CPI_URL: "https://acme-tmn.hci.eu1.hana.ondemand.com" });
    expect((await health()).basis.externalLogging).toBe("not_available");
    expect(requests(STATUS)).toHaveLength(0);
  });

  it.each([
    ["https://acme.it-cpi018.cfapps.eu10-003.hana.ondemand.com", "cloud-foundry"],
    ["https://acme-tmn.hci.eu1.hana.ondemand.com/api", "neo"],
    ["https://gateway.example.test/cfapps", "unknown"],
    [undefined, "unknown"],
  ])("%s is on platform %s", (url, platform) => {
    expect(platformOf(url)).toBe(platform);
  });
});

describe("error texts", () => {
  const CHAIN = `org.apache.camel.CamelExecutionException: Exception occurred ${"at com.example.Step ".repeat(60)}Caused by: java.net.UnknownHostException: erp.example.test`;

  it("keep the start and the root cause at the end, with a mark between", async () => {
    await tenant({ runs: runs(1, { status: "FAILED", error: CHAIN }) });
    const { error } = (await health()).lastFailure as { error: string };
    expect(error.startsWith("org.apache.camel.CamelExecutionException")).toBe(true);
    expect(error.endsWith("Caused by: java.net.UnknownHostException: erp.example.test")).toBe(true);
    const [head, tail] = error.split(/ … \[\d+ characters left out\] … /);
    expect([head?.length, tail?.length]).toEqual([300, 500]);
    expect((await summary()).byIntegrationFlow[0].lastError).toBe(error);
  });

  it("stay readable when they quote the web page of a receiver", async () => {
    const quoted =
      "HttpResponseException: 503, responseBody: <html><head><title>Maintenance</title></head></html> Caused by: pool exhausted";
    await tenant({ runs: runs(1, { status: "FAILED", error: quoted }) });
    expect((await health()).lastFailure).toMatchObject({ error: quoted });
    expect((await summary()).byIntegrationFlow[0].lastError).toBe(quoted);
    const logs = await call("sap_cpi_get_message_processing_logs", { detail: "error_info", messageGuid: "FAILED0" });
    expect(logs.json()).toMatchObject({ errorText: quoted });
  });

  it("stay whole up to 800 characters and never show a query string", () => {
    expect(errorExcerpt("x".repeat(800))).toBe("x".repeat(800));
    expect(errorExcerpt("x".repeat(801))).toBe(`${"x".repeat(300)} … [1 characters left out] … ${"x".repeat(500)}`);
    expect(errorExcerpt("GET https://erp.example.test/a?token=abc123\n failed")).toBe(
      "GET https://erp.example.test/a?… failed",
    );
  });

  it("are read from up to three messages per flow and listed once each", async () => {
    const refused = (order: number) => `Order ${order}: connection to 10.0.0.${order % 200}:443 refused`;
    await tenant({
      runs: [
        ...runs(1, { status: "FAILED", hoursAgo: 1, error: refused(4711) }, "a"),
        ...runs(1, { status: "FAILED", hoursAgo: 2, error: "Mapping failed: field Amount is missing" }, "b"),
        ...runs(1, { status: "FAILED", hoursAgo: 3, error: refused(12) }, "c"),
        ...runs(1, { status: "FAILED", hoursAgo: 4, error: "Not read any more" }, "d"),
      ],
    });
    const { errors, lastError } = (await summary()).byIntegrationFlow[0] as Json;
    expect(errors).toMatchObject([
      { messageGuid: "a0", messages: 2, error: refused(4711) },
      { messageGuid: "b0", messages: 1, error: "Mapping failed: field Amount is missing" },
    ]);
    expect(lastError).toBe(refused(4711));
    expect(errors[0].fingerprint).not.toBe(errors[1].fingerprint);
    expect(requests("/ErrorInformation/$value")).toHaveLength(3);
  });

  it("have a fingerprint without IDs, numbers and times", () => {
    const texts = [
      "HTTP 500 at 2026-12-24T10:11:12.345Z for order 4711 (9f1c2d3e-1111-4222-8333-444455556666). The MPL ID for the failed message is : AGc1wXyZ_0123456789abcdefghi",
      "HTTP 503 at 2026-01-02T01:02:03+01:00 for order 12 (00000000-aaaa-4bbb-8ccc-1234567890ab). The MPL ID for the failed message is : AFabcdefghijklmnopqrstuvwxyz",
    ];
    expect(new Set(texts.map((text) => errorFingerprint(text))).size).toBe(1);
    const times = ["Wed Dec 24 10:11:12 UTC 2026", "Fri Jan 2 01:02:03 UTC 2026", "Friday, 2 January 01:02 UTC 2027"];
    expect(new Set(times.map((time) => errorFingerprint(`Timeout at ${time}`))).size).toBe(1);
    // An ID that no rule recognises is known from the message itself; a short one could be part of a word.
    expect(errorFingerprint("No receiver for acme-order", ["acme-order"])).toBe(
      errorFingerprint("No receiver for globex-order", ["globex-order"]),
    );
    expect(errorFingerprint("No receiver", ["No"])).toBe(errorFingerprint("No receiver"));

    const distinct = ["Connection refused", "Connection reset", "Http4OperationFailedException", "Marketing-1 failed"];
    expect(new Set(distinct.map((text) => errorFingerprint(text))).size).toBe(distinct.length);
  });

  it("keep their fingerprint from version to version, because clients store it", () => {
    expect(errorFingerprint("Connection to 10.0.0.1:443 refused for order 4711")).toBe("95ba085f672e");
    expect(errorFingerprint("com.sap.it.rt.adapter.http.api.exception.HttpResponseException: 401")).toBe(
      "ed03be76a700",
    );
  });

  it("stay readable when a long text has no variable part", () => {
    const text = `${"a".repeat(200_000)} ${"1a".repeat(50_000)}`;
    const started = performance.now();
    errorFingerprint(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("sap_cpi_get_message_processing_logs", () => {
  const logs = async (args: Record<string, unknown>) => call("sap_cpi_get_message_processing_logs", args);

  it("error_info returns the text with SAP's metadata", async () => {
    const long = `Start ${"x".repeat(10_000)} Caused by: java.net.UnknownHostException`;
    await tenant({
      runs: [
        ...runs(1, { status: "FAILED", error: "Mapping failed" }),
        { guid: "long", status: "FAILED", error: long },
      ],
    });
    expect((await logs({ detail: "error_info", messageGuid: "FAILED0" })).json()).toEqual({
      MessageGuid: "FAILED0",
      Type: "HTTP",
      LastErrorModelStepId: "Step_3",
      errorText: "Mapping failed",
    });
    const { errorText } = (await logs({ detail: "error_info", messageGuid: "long" })).json();
    expect(errorText).toMatch(
      /^Start x{1994} … \[\d+ characters left out\] … x+ Caused by: java\.net\.UnknownHostException$/,
    );
  });

  it("error_info passes on that SAP has no such message", async () => {
    await tenant({});
    const result = await logs({ detail: "error_info", messageGuid: "unknown" });
    expect(result.isError).toBe(true);
    expect(result.body).toMatch(/^\[UPSTREAM_NOT_FOUND\] /);
  });

  it.each(["RETRY", "CANCELLED", "DISCARDED", "ABANDONED"])("lists messages in status %s", async (status) => {
    await tenant({ runs: [...runs(2), ...runs(1, { status })] });
    expect((await logs({ status })).json()).toHaveLength(1);
    expect(filters("/MessageProcessingLogs")).toEqual([`Status eq '${status}'`]);
  });

  it("lists a time window", async () => {
    await tenant({ runs: [...runs(1, { hoursAgo: 1 }, "new"), ...runs(1, { hoursAgo: 5 }, "old")] });
    const list = (await logs({ from: "2025-12-31T20:00:00+01:00", to: "2025-12-31T22:00:00Z" })).json();
    expect(list).toMatchObject([{ MessageGuid: "old0" }]);
    expect(filters("/MessageProcessingLogs")).toEqual([
      "LogStart ge datetime'2025-12-31T19:00:00' and LogStart lt datetime'2025-12-31T22:00:00'",
    ]);
  });
});

describe("from and to", () => {
  const FROM_TO = "LogStart ge datetime'2025-12-31T08:00:00' and LogStart lt datetime'2025-12-31T12:00:00'";
  const window = { from: "2025-12-31T09:00:00+01:00", to: "2025-12-31T12:00:00Z" };

  it("bound every message diagnostic, next to sinceHours", async () => {
    await tenant({ runs: MOSTLY_FINE });
    // Clients that fill in every parameter send sinceHours too: from takes its place.
    expect((await health({ ...window, sinceHours: 24 })).window).toEqual({
      from: "2025-12-31T08:00:00.000Z",
      to: "2025-12-31T12:00:00.000Z",
      hours: 4,
    });
    expect(filters("/$count")).toContain(`IntegrationFlowName eq 'acme_orders' and ${FROM_TO}`);
    expect((await summary(window)).window.hours).toBe(4);
    expect(filters("/$count")).toContain(FROM_TO);
  });

  it("bound the search by business key, also among the hits of a custom header", async () => {
    const headers = { order_number: "4711" };
    await tenant({ runs: [1, 14, 30].flatMap((hoursAgo) => runs(1, { hoursAgo, headers }, `h${hoursAgo}-`)) });
    const search = await call("sap_cpi_find_messages_by_business_key", {
      key: "4711",
      searchIn: "custom_header",
      headerName: "order_number",
      ...window,
    });
    expect(search.json()).toMatchObject({ found: 1, hitsRead: 3, messages: [{ messageGuid: "h14-0" }] });

    h!.recorder.respondWith(() => Response.json({ d: { results: [], __count: "0" } }));
    await call("sap_cpi_find_messages_by_business_key", { key: "4711", ...window });
    expect(filters("/MessageProcessingLogs").at(-1)).toBe(`ApplicationMessageId eq '4711' and ${FROM_TO}`);
    await call("sap_cpi_find_messages_by_business_key", { key: "4711", to: window.to });
    expect(filters("/MessageProcessingLogs").at(-1)).toBe(
      "ApplicationMessageId eq '4711' and LogStart lt datetime'2025-12-31T12:00:00'",
    );
  });

  it("count sinceHours back from to, and include the second that to touches", async () => {
    await tenant({ runs: MOSTLY_FINE });
    await summary({ to: "2025-12-31T12:00:00.250Z", sinceHours: 2 });
    expect(filters("/$count")).toEqual([
      "LogStart ge datetime'2025-12-31T10:00:00' and LogStart lt datetime'2025-12-31T12:00:01'",
    ]);
  });

  it.each([
    [{ from: "2025-12-31T09:00:00" }, "from must be an ISO 8601 time with a zone"],
    [{ to: "yesterday" }, "to must be an ISO 8601 time with a zone"],
    [{ from: "2025-13-31T09:00:00Z" }, "from must be an ISO 8601 time with a zone"],
    [{ from: "2026-01-02T00:00:00Z" }, "from must be earlier than to"],
    [{ from: "2025-12-31T12:00:00Z", to: "2025-12-31T12:00:00Z" }, "from must be earlier than to"],
  ])("refuses %j before anything is sent", async (args, message) => {
    await tenant({ runs: MOSTLY_FINE });
    const result = await call("sap_cpi_summarize_failures", args);
    expect(result.isError).toBe(true);
    expect(result.body).toContain(`[INVALID_REQUEST] ${message}`);
    expect(requests()).toHaveLength(0);
  });
});

describe("lists that SAP cuts", () => {
  const search = async () =>
    (
      await call("sap_cpi_find_messages_by_business_key", {
        key: "4711",
        searchIn: "custom_header",
        headerName: "order_number",
      })
    ).json();
  const orders = (count: number) => runs(count, { headers: { order_number: "4711" } }, "hit");

  it("a custom header search pages on and reports how many hits were read", async () => {
    await tenant({ runs: orders(230) });
    expect(await search()).toMatchObject({ found: 230, hitsRead: 230, complete: false });
    expect(requests("CustomHeaderProperties").map((url) => url.searchParams.get("$skip"))).toEqual([
      null,
      "100",
      "200",
    ]);
  });

  it("a custom header search stops at 500 hits", async () => {
    await tenant({ runs: orders(620) });
    const result = await search();
    expect(result).toMatchObject({ found: 500, hitsRead: 500, complete: false });
    expect(result.messages).toHaveLength(10);
  });

  it("a custom header search is complete when every hit was read and is listed", async () => {
    await tenant({ runs: orders(3) });
    expect(await search()).toMatchObject({ found: 3, hitsRead: 3, complete: true });
  });

  it("counts a message once that carries the property twice", async () => {
    await tenant({ runs: orders(1) });
    const once = sapMessageLog({ runs: orders(1) });
    h!.recorder.respondWith((request) => {
      if (!request.url.pathname.endsWith("CustomHeaderProperties")) return once(request);
      const log = { MessageGuid: "hit0", Status: "COMPLETED" };
      return Response.json({ d: { results: [{ Log: log }, { Log: log }, { Log: null }] } });
    });
    expect(await search()).toMatchObject({ found: 1, hitsRead: 3 });
  });

  it.each([
    ["sap_cpi_check_expiring_security_material", "KeystoreEntries"],
    ["sap_cpi_get_inbound_access_log", "LogFiles"],
  ])("%s follows SAP's next link, and says so when it can't read everything", async (tool, collection) => {
    await tenant({});
    const pagesOf = (pages: number) =>
      h!.recorder.respondWith(({ url }) => {
        if (!url.pathname.endsWith(`/${collection}`)) return undefined;
        const page = Number(url.searchParams.get("$skiptoken") ?? 0);
        const next = page + 1 < pages ? { __next: `${collection}?$skiptoken=${page + 1}` } : {};
        return Response.json({ d: { results: [{ Alias: `a${page}`, Name: `f${page}` }], ...next } });
      });
    pagesOf(3);
    const whole = (await call(tool)).json();
    expect(whole.complete).toBe(true);
    expect(whole.logFiles ?? whole.summary.keystoreEntries).toBe(3);
    pagesOf(9);
    expect((await call(tool)).json().complete).toBe(false);
  });

  it("a summary reads on where SAP cuts a page", async () => {
    await tenant({});
    h!.recorder.respondWith(({ url }) => {
      if (url.pathname.endsWith("/$count")) return new Response("4", { headers: { "content-type": "text/plain" } });
      if (!(url.searchParams.get("$filter") ?? "").includes("'FAILED'")) return undefined;
      const rest = url.searchParams.has("$skiptoken");
      const results = [1, 2].map((n) => ({
        MessageGuid: `${rest ? "b" : "a"}${n}`,
        IntegrationFlowName: "acme_orders",
      }));
      return Response.json({ d: { results, __count: "4", ...(rest ? {} : { __next: "x?$skiptoken=2" }) } });
    });
    expect(await summary({ errorSamples: 0 })).toMatchObject({ failed: 4, analysed: 4, complete: true });
  });
});

describe("the prompt for failed messages", () => {
  const render = async (args: Record<string, string>) => {
    const { messages } = await h!.client.getPrompt({ name: "cpi-troubleshoot-failed-messages", arguments: args });
    return messages.map((m) => (m.content.type === "text" ? m.content.text : "")).join("\n");
  };

  it("starts from the diagnostic tools and names only tools and parameters that exist", async () => {
    await tenant({});
    const { tools } = await h!.client.listTools();
    for (const args of [{}, { messageGuid: "AGabc" }]) {
      const text = await render(args as Record<string, string>);
      const names = [...text.matchAll(/'(sap_[a-z_]+)'/g)].map((match) => match[1]);
      expect(names[0]).toBe(
        "messageGuid" in args ? "sap_cpi_get_message_processing_logs" : "sap_cpi_summarize_failures",
      );
      expect(names).toContain("sap_cpi_get_process_health");
      for (const name of names) expect(tools.map((tool) => tool.name)).toContain(name);
      expect(text).toContain("basis");
    }
    expect(await render({ messageGuid: "AGabc" })).toContain("AGabc");
  });
});
