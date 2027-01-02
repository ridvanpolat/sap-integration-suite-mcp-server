/**
 * tests/domains/OlderMessages.test.ts
 *
 * Messages that started before the window of a report and aren't finished. A report counts by the start, so one that SAP
 * has been trying again for days is in none of its numbers. ProcessHealth.test.ts compares the numbers of a health
 * report with any log.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
} from "../characterization/harness.js";
import type { SapClient } from "../../src/core/apiClient.js";
import { RequestCancelledError } from "../../src/core/http/transport.js";
import { errorFingerprint } from "../../src/domains/CloudIntegration/tools/error-fingerprint.js";
import { olderInRetry, olderUnfinished } from "../../src/domains/CloudIntegration/tools/older-messages.js";
import { closed, problemsOf } from "../support/structured-results.js";
import {
  ended,
  HOUR,
  NOW,
  runs,
  sapError,
  sapMessageLog,
  type MessageLogOptions,
  type Run,
} from "../support/sap-message-log.js";

const TOOL = "sap_cpi_get_process_health";
const SUMMARY = "sap_cpi_summarize_failures";
const DAY = 24 * HOUR;
const NONE = { messages: 0 };

let h: ConnectedHarness;
let schema: Record<string, unknown>;
let summarySchema: Record<string, unknown>;

beforeEach(async () => {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, SAP_RETRY_BASE_DELAY_MS: "1" });
  freezeNondeterminism();
  const { tools } = await h.client.listTools();
  const schemaOf = (tool: string) => closed(tools.find(({ name }) => name === tool)?.outputSchema ?? {});
  [schema, summarySchema] = [schemaOf(TOOL), schemaOf(SUMMARY)];
});
afterEach(() => h.close());

const iso = (ms: number) => new Date(ms).toISOString();
/** The lists of messages that SAP was asked for. */
const lists = (part = "") =>
  h.recorder.calls
    .map(({ url }) => decodeURIComponent(url).replaceAll("+", " "))
    .filter((url) => url.includes("/MessageProcessingLogs") && url.includes(part));
const OLDER = "LogStart lt ";
/** The messages whose error text SAP was asked for. */
const errorTexts = () => lists("/ErrorInformation/").map((url) => /\('([^']+)'\)/.exec(url)?.[1]);

async function health(log: MessageLogOptions | undefined, args: Record<string, unknown> = {}) {
  if (log) h.recorder.respondWith(sapMessageLog(log));
  h.recorder.calls.length = 0;
  const result = await h.client.callTool({ name: TOOL, arguments: { integrationFlowId: "acme_orders", ...args } });
  expect(result.isError, textOf(result)).toBeFalsy();
  const { item, basis } = JSON.parse(JSON.stringify(result.structuredContent)) as {
    item: Record<string, unknown> & { older_unfinished: Record<string, unknown> };
    basis: { notes?: string[] };
  };
  expect(problemsOf(schema, result.structuredContent)).toBeUndefined();
  return { item, basis, text: JSON.parse(textOf(result)) as Record<string, unknown> };
}

/** The same answers as this log, but for the lists of older messages. */
const withOlder = (log: MessageLogOptions, answer: (url: URL) => Response | undefined) => {
  const others = sapMessageLog(log);
  h.recorder.respondWith((request) => {
    const isOlder = request.url.searchParams.get("$filter")?.includes(OLDER);
    return (isOlder && answer(request.url)) || others(request);
  });
};

/** Started nine days ago, and tried again until half a day ago. */
const retried = (guid: string, daysAgo = 9, run: Partial<Run> = {}): Run =>
  ended(DAY / 2, { guid, status: "RETRY", ranMs: daysAgo * DAY - DAY / 2, error: "Refused", ...run });
const waiting = (guid: string, daysAgo: number): Run =>
  ended(daysAgo * DAY, { guid, status: "PROCESSING", ranMs: null });

it("shows messages that SAP has been trying again for days, in a flow without one in the window", async () => {
  const log = { runs: [retried("AGsecond", 6), retried("AGthird", 4), retried("AGfirst")] };
  const { item, basis, text } = await health(log);
  expect(item).toMatchObject({
    verdict: "no_messages",
    messages: { completed: 0, failed: 0, retry: 0, escalated: 0, processing: 0, total: 0 },
    failure_rate: null,
  });
  expect(basis.notes).toEqual([expect.stringMatching(/^SAP's log holds no message .* that started in the window\./)]);
  const [startedAt, endedAt] = [iso(NOW - 9 * DAY), iso(NOW - DAY / 2)];
  expect(item.older_unfinished).toEqual({
    retry: { messages: 3, oldest: { message_guid: "AGfirst", started_at: startedAt, ended_at: endedAt } },
    processing: NONE,
  });
  expect(text["olderUnfinished"]).toEqual({
    retry: { messages: 3, oldest: { messageGuid: "AGfirst", startedAt, endedAt } },
    processing: NONE,
  });
});

it("shows since when messages are in process, and no end: that says nothing about one in process", async () => {
  const withEnd = ended(HOUR, { guid: "AGolder", status: "PROCESSING", ranMs: 4 * DAY });
  const { item } = await health({ runs: [waiting("AGold", 3), withEnd, ...runs(3)] });
  expect(item).toMatchObject({ verdict: "healthy", messages: { processing: 0, total: 3 } });
  expect(item.older_unfinished).toEqual({
    retry: NONE,
    processing: { messages: 2, oldest: { message_guid: "AGolder", started_at: iso(NOW - 4 * DAY - HOUR) } },
  });
});

it("says that a message can have been delivered if SAP's log wouldn't show it", async () => {
  // SAP: at this level "a final successful retry isn't recorded".
  const delivered = "SAP doesn't record a retry that succeeds. So they may have been delivered.";
  for (const [level, isDoubtful] of [
    ["ERROR", true],
    ["INFO", false],
    [null, false],
  ] as const) {
    const { item, basis, text } = await health({ runs: [retried("AGold", 9, { level }), ...runs(3)] });
    expect(item).toMatchObject({ failure_rate: 0, older_unfinished: { retry: { messages: 1 } } });
    expect(basis.notes?.filter((note) => note.includes(delivered)) ?? []).toHaveLength(isDoubtful ? 1 : 0);
    expect(text["basis"]).toMatchObject(isDoubtful ? { notes: basis.notes } : {});
  }
  // For one in process that says nothing.
  const { basis } = await health({ runs: [{ ...waiting("AGwaiting", 3), level: "ERROR" }] });
  expect(basis.notes?.filter((note) => note.includes(delivered))).toEqual([]);
});

it("leaves out what is finished, and the messages of other flows", async () => {
  const finished = ["COMPLETED", "FAILED", "ESCALATED", "CANCELLED", "DISCARDED", "ABANDONED"].map((status) =>
    ended(DAY / 2, { guid: status, status, ranMs: 5 * DAY }),
  );
  const { item } = await health({ runs: [...finished, retried("AGother", 5, { flow: "acme_invoices" })] });
  expect(item.older_unfinished).toEqual({ retry: NONE, processing: NONE });
});

it("changes no other number, no rate and no verdict, and takes two requests at the end", async () => {
  const history = runs(230, { hoursAgo: 20 }, "old");
  const failed = ended(HOUR, { guid: "AGfailed", status: "FAILED", error: "Refused" });
  const logs: ReadonlyArray<readonly Run[]> = [
    [],
    [...runs(3)],
    [...history],
    [
      ...history,
      failed,
      ended(HOUR / 2, { guid: "AGretry", status: "RETRY", error: "Refused" }),
      waiting("AGnew", 0.1),
    ],
  ];
  for (const log of logs) {
    const { item: before, text: textBefore } = await health({ runs: log });
    const usual = lists().length;
    expect(lists(OLDER)).toHaveLength(2);
    const older = [retried("AGold"), waiting("AGolder", 20), waiting("AGoldest", 25)];
    const { item, text } = await health({ runs: [...log, ...older] });
    expect(item).toEqual({ ...before, older_unfinished: item.older_unfinished });
    expect(item.older_unfinished).toMatchObject({ retry: { messages: 1 }, processing: { messages: 2 } });
    expect(text).toEqual({ ...textBefore, olderUnfinished: text["olderUnfinished"] });
    expect(lists()).toHaveLength(usual);
    expect(lists().slice(-2)).toEqual(lists(OLDER));
    expect(errorTexts()).not.toContain("AGold");
  }
});

it("has each message in the window or before it, and none in both", async () => {
  // SAP's filter takes whole seconds, so the window starts with the second of `from`.
  const from = NOW - 5 * HOUR + 700;
  const start = NOW - 5 * HOUR;
  const at = (ms: number, guid: string) => ended(NOW - ms, { guid, status: "RETRY", ranMs: null, error: "Refused" });
  for (const wholeSeconds of [true, false]) {
    const log = { runs: [at(start - 1, "AGbefore"), at(start, "AGin"), at(from, "AGfrom")], wholeSeconds };
    const { item } = await health(log, { from: iso(from) });
    expect(item).toMatchObject({ messages: { retry: 2, total: 2 } });
    expect(item.older_unfinished).toEqual({
      retry: { messages: 1, oldest: { message_guid: "AGbefore", started_at: iso(start - 1) } },
      processing: NONE,
    });
  }
});

it("is about now, also for a window in the past", async () => {
  const log = { runs: [retried("AGold"), retried("AGlater", 2), ...runs(3, { hoursAgo: 7 * 24 - 1 })] };
  const { item } = await health(log, { from: iso(NOW - 8 * DAY), to: iso(NOW - 6 * DAY) });
  expect(item).toMatchObject({ verdict: "healthy", messages: { total: 3 } });
  expect(item.older_unfinished).toMatchObject({ retry: { messages: 1, oldest: { message_guid: "AGold" } } });
});

describe("the number of older messages", () => {
  const many = (count: number) => Array.from({ length: count }, (_, n) => retried(`AG${n}`, 2 + n / 100));

  it.each([
    // The last column: requests besides the two lists.
    [19, undefined, 0],
    [20, undefined, 1],
    [21, undefined, 0],
    [300, undefined, 0],
    [19, null, 1],
    [21, null, 1],
    [300, String, 1],
  ])("is right for %i of them (a list says %s)", async (count, inlineCount, more) => {
    const { item } = await health({ runs: many(count), ...(inlineCount !== undefined && { inlineCount }) });
    expect(item.older_unfinished).toMatchObject({
      retry: { messages: count, oldest: { message_guid: `AG${count - 1}` } },
    });
    // A tenant that gives no number is asked for each of the two.
    expect(lists(OLDER).filter((url) => url.includes("/$count"))).toHaveLength(inlineCount === null ? 2 : more);
  });

  it("comes with the earliest twenty, whatever there are", async () => {
    await health({ runs: many(300) });
    for (const url of lists(OLDER)) {
      expect(url).toContain(" and LogStart lt datetime'2025-12-31T00:00:00'&$orderby=LogStart&$top=20&");
    }
  });

  it("comes with the earliest of those read, in whatever order SAP lists them", async () => {
    const at = (daysAgo: number) => `/Date(${NOW - daysAgo * DAY})/`;
    const results = [3, 9, 5].map((daysAgo) => ({ MessageGuid: `AG${daysAgo}`, LogStart: at(daysAgo) }));
    withOlder({ runs: [] }, () =>
      Response.json({ d: { results: [{ MessageGuid: "AGnone" }, ...results], __count: "4" } }),
    );
    const { item } = await health(undefined);
    const oldest = { message_guid: "AG9", started_at: iso(NOW - 9 * DAY) };
    expect(item.older_unfinished).toMatchObject({ retry: { oldest }, processing: { oldest } });
  });
});

describe("a tenant that doesn't answer for older messages", () => {
  const log = { runs: [...runs(3), retried("AGold"), waiting("AGolder", 3)] };
  const unknown = (status: string, code: string) =>
    `How many messages from before the window are still in ${status} isn't known: ${code}.`;

  it.each([
    [500, "UPSTREAM_ERROR"],
    [503, "UPSTREAM_UNAVAILABLE"],
    [400, "UPSTREAM_BAD_REQUEST"],
  ])("gets asked once, and the report comes all the same: %i", async (status, code) => {
    withOlder(log, () => sapError(status));
    const { item, basis, text } = await health(undefined);
    expect(item).toMatchObject({ verdict: "healthy", messages: { completed: 3, total: 3 } });
    expect(item.older_unfinished).toEqual({ retry: null, processing: null });
    expect(basis.notes).toEqual([unknown("RETRY", code), unknown("PROCESSING", code)]);
    expect(text).toMatchObject({ olderUnfinished: { retry: null, processing: null }, basis: { notes: basis.notes } });
    expect(lists(OLDER)).toHaveLength(2);
  });

  it("can still say one of the two", async () => {
    withOlder(log, ({ searchParams }) =>
      searchParams.get("$filter")?.includes("'RETRY'") ? sapError(500) : undefined,
    );
    const { item, basis } = await health(undefined);
    expect(item.older_unfinished).toMatchObject({ retry: null, processing: { messages: 1 } });
    expect(basis.notes).toEqual([unknown("RETRY", "UPSTREAM_ERROR")]);
  });

  it("keeps nothing else from the report when it asks for a pause", async () => {
    const failed = ended(HOUR, { guid: "AGfailed", status: "FAILED", error: "Refused by the receiver" });
    const pause = { status: 429, headers: { "retry-after": "60" } };
    withOlder({ runs: [...runs(3), failed] }, () => new Response("Too many requests", pause));
    const { item, basis } = await health(undefined);
    expect(item).toMatchObject({
      verdict: "degraded",
      last_failure: { untrusted: { error: "Refused by the receiver" } },
      older_unfinished: { retry: null, processing: null },
    });
    const code = "UPSTREAM_RATE_LIMITED";
    expect(basis.notes).toEqual([unknown("RETRY", code), unknown("PROCESSING", code)]);
  });

  it("keeps no other report waiting for a place, or from getting one", async () => {
    await h.close();
    // Three reports of two requests each fill all places from the start.
    h = await connectHarness({ ...CHARACTERIZATION_ENV, SAP_MAX_CONCURRENCY: "2", SAP_MAX_QUEUE: "4" });
    freezeNondeterminism();
    await health({ runs: [] });
    const three = ["acme_orders", "acme_invoices", "acme_returns"].map((integrationFlowId) =>
      health(undefined, { integrationFlowId }),
    );
    for (const { item } of await Promise.all(three)) expect(item).toMatchObject({ messages: { total: 0 } });
  });

  it.each([
    ["entries that are no messages", { results: [null, null], __count: "2" }, "INTERNAL_ERROR"],
    ["an odd number, and none when asked for it", { results: [{}], __count: "2.5" }, "UPSTREAM_INVALID_RESPONSE"],
  ])("can answer with %s", async (_what, d, code) => {
    withOlder({ runs: runs(3) }, () => Response.json({ d }));
    const { item, basis } = await health(undefined);
    expect(item).toMatchObject({ messages: { total: 3 }, older_unfinished: { retry: null, processing: null } });
    expect(basis.notes).toEqual([unknown("RETRY", code), unknown("PROCESSING", code)]);
  });

  it("isn't an excuse for a cancelled call", async () => {
    const cancelled = new RequestCancelledError();
    const client = { request: () => Promise.reject(cancelled) } as unknown as SapClient;
    await expect(olderUnfinished(client, {}, new Date(NOW), true)).rejects.toBe(cancelled);
  });

  it("holds the report up for ten seconds at most, however many requests it takes", async () => {
    const twenty = Array.from({ length: 20 }, (_, n) => retried(`AG${n}`));
    const answer = sapMessageLog({ runs: [...runs(3), ...twenty] });
    // The list comes after six seconds, and would need a count. The stub passes this on like an answer.
    const late = (url: URL) =>
      new Promise((resolve) => {
        const request = { url, method: "GET", body: undefined };
        setTimeout(() => resolve(answer(request)), 6_000);
      }) as unknown as Response;
    withOlder({ runs: runs(3) }, late);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"], now: NOW });
    try {
      let done: Awaited<ReturnType<typeof health>> | undefined;
      const asked = health(undefined).then((report) => (done = report));
      await vi.advanceTimersByTimeAsync(9_900);
      expect(done).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      const { item, basis } = await asked;
      expect(item).toMatchObject({ messages: { total: 3 }, older_unfinished: { retry: null, processing: NONE } });
      expect(basis.notes).toEqual([unknown("RETRY", "UPSTREAM_TIMEOUT")]);
    } finally {
      vi.useRealTimers();
      freezeNondeterminism();
    }
  });
});

describe("with a messageFilter", () => {
  const orders = { sender: "SHOP", headers: { Interface: "ORDERS" } };
  const older = [retried("AGorder", 5, orders), retried("AGpayment", 9, { headers: { Interface: "PAYMENTS" } })];
  const byHeader = { messageFilter: { customHeader: { name: "Interface", value: "ORDERS" } } };
  const oneOrder = { retry: { messages: 1, oldest: { message_guid: "AGorder" } }, processing: NONE };
  const PROOF = "(a value that no message has)";

  it("has only the older messages of the interface", async () => {
    const { item } = await health({ runs: older }, { messageFilter: { sender: "SHOP" } });
    expect(item.older_unfinished).toMatchObject(oneOrder);
    for (const present of [[], runs(2, orders)]) {
      const { item: shared } = await health({ runs: [...older, ...present] }, byHeader);
      expect(shared.older_unfinished).toMatchObject(oneOrder);
      // Once is enough to know that the tenant filters by a custom header.
      expect(lists(PROOF)).toHaveLength(1);
    }
    await health({ runs: [] }, byHeader);
    expect(lists(PROOF)).toEqual([]);
  });

  it("says nothing about them if the tenant ignores the filter", async () => {
    const { item, basis } = await health({ runs: older, ignoresHeaderFilter: "in lists" }, byHeader);
    expect(item).toMatchObject({ messages: { total: 0 }, older_unfinished: { retry: null, processing: NONE } });
    expect(basis.notes?.[0]).toMatch(/still in RETRY isn't known: NOT_AVAILABLE\.$/);
  });
});

describe("a summary of failures", () => {
  type Counts = Record<string, unknown> & { older_unfinished: { retry: unknown } };

  async function summary(log: MessageLogOptions | undefined, args: Record<string, unknown> = {}) {
    if (log) h.recorder.respondWith(sapMessageLog(log));
    h.recorder.calls.length = 0;
    const result = await h.client.callTool({ name: SUMMARY, arguments: args });
    expect(result.isError, textOf(result)).toBeFalsy();
    const structured = JSON.parse(JSON.stringify(result.structuredContent)) as {
      summary: Counts;
      items: unknown[];
      basis: { notes?: string[] };
    };
    expect(problemsOf(summarySchema, result.structuredContent)).toBeUndefined();
    return { ...structured, text: JSON.parse(textOf(result)) as Record<string, unknown> };
  }
  const startedAt = iso(NOW - 9 * DAY);
  const endedAt = iso(NOW - DAY / 2);
  const FORMAT = "error-fingerprint/v2";
  const unknownText = (code: string) =>
    `The error text of the oldest message in RETRY from before the window isn't known: ${code}.`;
  /** The same answers as this log, but for the error texts. */
  const withErrorText = (log: MessageLogOptions, answer: () => Response | Promise<Response>) => {
    const others = sapMessageLog(log);
    h.recorder.respondWith((request) =>
      request.url.pathname.includes("/ErrorInformation") ? (answer() as Response) : others(request),
    );
  };

  it("shows those that SAP still tries again, of all integration flows, and the flow and error of the first", async () => {
    const older = [
      retried("AGsecond", 6),
      retried("AGfirst", 9, { flow: "acme_returns", error: "The queue is full" }),
      waiting("AGwaiting", 30),
      ended(DAY / 2, { guid: "AGfailed", status: "FAILED", ranMs: 20 * DAY, error: "Refused" }),
    ];
    const { summary: counts, items, basis, text } = await summary({ runs: [...older, ...runs(3)] });
    expect(counts).toMatchObject({ failed: 0, retry: 0, all_messages: 3, integration_flows_affected: 0 });
    expect(items).toEqual([]);
    const fingerprint = errorFingerprint("The queue is full");
    expect(counts.older_unfinished).toEqual({
      retry: {
        messages: 2,
        oldest: {
          message_guid: "AGfirst",
          started_at: startedAt,
          ended_at: endedAt,
          fingerprint,
          fingerprint_format: FORMAT,
          untrusted: { integration_flow_id: "acme_returns", error: "The queue is full" },
        },
      },
    });
    const oldest = { messageGuid: "AGfirst", integrationFlow: "acme_returns", startedAt, endedAt };
    expect(text["olderUnfinished"]).toEqual({
      retry: {
        messages: 2,
        oldest: { ...oldest, error: "The queue is full", fingerprint, fingerprintFormat: FORMAT },
      },
    });
    expect(basis.notes).toBeUndefined();
    expect(errorTexts()).toEqual(["AGfirst"]);
  });

  it("gives the error of the oldest the fingerprint that the same error has in the window", async () => {
    const older = retried("AGold", 9, { error: "Order 4711 refused by host 10.0.0.1 after 30 s" });
    const failed = ended(HOUR, {
      ...{ guid: "AGfailed", status: "FAILED", flow: "acme_invoices" },
      error: "Order 4712 refused by host 10.0.0.2 after 31 s",
    });
    const { summary: counts, items } = await summary({ runs: [older, failed] });
    const [flow] = items as Array<{ errors: Array<{ fingerprint: string }> }>;
    expect(flow?.errors).toHaveLength(1);
    expect(counts.older_unfinished).toMatchObject({
      retry: { oldest: { fingerprint: flow?.errors[0]?.fingerprint, fingerprint_format: FORMAT } },
    });
  });

  it("shortens a long error text like any other", async () => {
    const long = `${"Start ".repeat(200)}the reason`;
    const { summary: counts } = await summary({ runs: [retried("AGold", 9, { error: long })] });
    const { oldest } = counts.older_unfinished.retry as {
      oldest: { fingerprint: string; untrusted: { error: string } };
    };
    expect(oldest.untrusted.error).toMatch(/^Start .* … \[\d+ characters left out\] … .*the reason$/);
    expect(oldest.untrusted.error.length).toBeLessThan(900);
    // It goes by the whole text.
    expect(oldest.fingerprint).toBe(errorFingerprint(long));
  });

  it("has no error of the oldest if SAP has none", async () => {
    for (const error of [undefined, " "]) {
      const { summary: counts, basis, text } = await summary({ runs: [retried("AGold", 9, { error }), ...runs(3)] });
      expect(counts.older_unfinished).toEqual({
        retry: {
          messages: 1,
          oldest: {
            ...{ message_guid: "AGold", started_at: startedAt, ended_at: endedAt },
            untrusted: { integration_flow_id: "acme_orders" },
          },
        },
      });
      expect(text["olderUnfinished"]).toEqual({
        retry: { messages: 1, oldest: { messageGuid: "AGold", integrationFlow: "acme_orders", startedAt, endedAt } },
      });
      expect(basis.notes).toBeUndefined();
    }
  });

  it.each([
    [500, "UPSTREAM_ERROR"],
    [429, "UPSTREAM_RATE_LIMITED"],
    [403, "UPSTREAM_FORBIDDEN"],
  ])("says so if SAP doesn't give the error of the oldest, and has everything else: %i", async (status, code) => {
    withErrorText({ runs: [...runs(3), retried("AGold")] }, () => sapError(status));
    const { summary: counts, basis, text } = await summary(undefined);
    expect(counts).toMatchObject({ failed: 0, all_messages: 3 });
    expect(counts.older_unfinished).toEqual({
      retry: {
        messages: 1,
        oldest: {
          ...{ message_guid: "AGold", started_at: startedAt, ended_at: endedAt },
          untrusted: { integration_flow_id: "acme_orders" },
        },
      },
    });
    expect(basis.notes).toEqual([unknownText(code)]);
    expect(text["basis"]).toMatchObject({ notes: basis.notes });
    // It isn't worth a second try.
    expect(errorTexts()).toEqual(["AGold"]);
  });

  it("has both notes if SAP's log wouldn't show a delivery either", async () => {
    withErrorText({ runs: [retried("AGold", 9, { level: "ERROR" }), ...runs(3)] }, () => sapError(500));
    const { basis } = await summary(undefined);
    expect(basis.notes).toEqual([expect.stringMatching(/may have been delivered\.$/), unknownText("UPSTREAM_ERROR")]);
  });

  it("reads no error text at all with errorSamples 0", async () => {
    const failed = ended(HOUR, { guid: "AGfailed", status: "FAILED", error: "Refused" });
    const { summary: counts, basis } = await summary({ runs: [failed, retried("AGold")] }, { errorSamples: 0 });
    expect(counts.older_unfinished).toEqual({
      retry: {
        messages: 1,
        oldest: {
          ...{ message_guid: "AGold", started_at: startedAt, ended_at: endedAt },
          untrusted: { integration_flow_id: "acme_orders" },
        },
      },
    });
    expect(basis.notes).toBeUndefined();
    expect(errorTexts()).toEqual([]);
  });

  it("waits ten seconds at most for the number and the error together", async () => {
    const others = sapMessageLog({ runs: [...runs(3), retried("AGold")] });
    // Both come after six seconds. The stub passes this on like an answer.
    h.recorder.respondWith((request) => {
      const isLate = /ErrorInformation|LogStart lt /.test(decodeURIComponent(request.url.href).replaceAll("+", " "));
      if (!isLate) return others(request);
      return new Promise((resolve) => {
        setTimeout(() => resolve(others(request)), 6_000);
      }) as unknown as Response;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"], now: NOW });
    try {
      let done: Awaited<ReturnType<typeof summary>> | undefined;
      const asked = summary(undefined).then((report) => (done = report));
      await vi.advanceTimersByTimeAsync(9_900);
      expect(done).toBeUndefined();
      await vi.advanceTimersByTimeAsync(200);
      const { summary: counts, basis } = await asked;
      expect(counts).toMatchObject({
        all_messages: 3,
        older_unfinished: { retry: { messages: 1, oldest: { message_guid: "AGold" } } },
      });
      expect(basis.notes).toEqual([unknownText("UPSTREAM_TIMEOUT")]);
    } finally {
      vi.useRealTimers();
      freezeNondeterminism();
    }
  });

  it("ends with the call if it is cancelled while the error is read", async () => {
    const cancelled = new RequestCancelledError();
    const list = { d: { results: [{ MessageGuid: "AGold", LogStart: `/Date(${NOW - DAY})/` }], __count: "1" } };
    const client = {
      request: ({ path }: { path: string }) =>
        path.includes("/ErrorInformation") ? Promise.reject(cancelled) : Promise.resolve({ status: 200, data: list }),
    } as unknown as SapClient;
    await expect(olderInRetry([client, {}, new Date(NOW), true], { withError: true })).rejects.toBe(cancelled);
  });

  it("has those of one integration flow if one is asked for", async () => {
    const older = [retried("AGother", 9, { flow: "acme_returns" }), retried("AGown", 6)];
    const { summary: counts } = await summary({ runs: older }, { integrationFlowId: "acme_orders" });
    expect(counts).toMatchObject({
      all_messages: 0,
      older_unfinished: { retry: { messages: 1, oldest: { message_guid: "AGown" } } },
    });
    const { summary: none } = await summary({ runs: older }, { integrationFlowId: "acme_invoices" });
    expect(none.older_unfinished).toEqual({ retry: NONE });
  });

  it("changes no other number, and takes two requests at the end, one without any", async () => {
    const failed = runs(3, { status: "FAILED", error: "Refused" });
    const inRetry = runs(2, { status: "RETRY", error: "Refused" });
    const older = [retried("AGold"), waiting("AGolder", 20)];
    const logs: ReadonlyArray<readonly Run[]> = [[], runs(3), [...runs(230, {}, "many"), ...failed, ...inRetry]];
    for (const args of [{}, { integrationFlowId: "acme_orders" }]) {
      for (const log of logs) {
        const before = await summary({ runs: log }, args);
        const usual = lists().length;
        expect(lists().at(-1)).toBe(lists(OLDER)[0]);
        const after = await summary({ runs: [...log, ...older] }, args);
        const { older_unfinished: found, ...others } = after.summary;
        expect(found).toMatchObject({ retry: { messages: 1 } });
        expect({ ...others, older_unfinished: { retry: NONE } }).toEqual(before.summary);
        expect([after.items, after.basis]).toEqual([before.items, before.basis]);
        expect(after.text).toEqual({ ...before.text, olderUnfinished: after.text["olderUnfinished"] });
        expect(lists()).toHaveLength(usual + 1);
        expect(lists(OLDER)).toEqual([expect.stringContaining("Status eq 'RETRY'")]);
        expect(lists().slice(-2)).toEqual([lists(OLDER)[0], expect.stringContaining("('AGold')/ErrorInformation/")]);
      }
    }
  });

  it("says that one can have been delivered if SAP's log wouldn't show it", async () => {
    const { basis, text } = await summary({ runs: [retried("AGold", 9, { level: "ERROR" }), ...runs(3)] });
    expect(basis.notes).toEqual([expect.stringMatching(/a retry that succeeds\. So they may have been delivered\.$/)]);
    expect(text["basis"]).toMatchObject({ notes: basis.notes });
  });

  it("comes without them if SAP doesn't answer, and has everything else", async () => {
    const failed = ended(HOUR, { guid: "AGfailed", status: "FAILED", error: "Refused by the receiver" });
    for (const [status, code] of [
      [500, "UPSTREAM_ERROR"],
      [429, "UPSTREAM_RATE_LIMITED"],
    ] as const) {
      withOlder({ runs: [...runs(3), failed, retried("AGold")] }, () => sapError(status));
      const { summary: counts, items, basis, text } = await summary(undefined);
      expect(counts).toMatchObject({ failed: 1, failure_rate: 0.25, older_unfinished: { retry: null } });
      expect(items).toMatchObject([{ errors: [{ untrusted: { error: "Refused by the receiver" } }] }]);
      expect(basis.notes).toEqual([
        `How many messages from before the window are still in RETRY isn't known: ${code}.`,
      ]);
      expect(text).toMatchObject({ olderUnfinished: { retry: null } });
      expect(lists(OLDER)).toHaveLength(1);
    }
  });

  it("names no flow for a message of which SAP doesn't say it", async () => {
    const started = `/Date(${NOW - 9 * DAY})/`;
    withOlder({ runs: [] }, () =>
      Response.json({ d: { results: [{ MessageGuid: "AGold", LogStart: started }], __count: "1" } }),
    );
    const { summary: counts, basis } = await summary(undefined);
    expect(counts.older_unfinished.retry).toEqual({
      messages: 1,
      oldest: { message_guid: "AGold", started_at: startedAt, untrusted: {} },
    });
    expect(basis.notes?.filter((note) => note.includes("error text"))).toEqual([]);
  });

  it("names no oldest and reads no error if SAP doesn't say when it started", async () => {
    withOlder({ runs: [] }, () => Response.json({ d: { results: [{ MessageGuid: "AGold" }], __count: "1" } }));
    const { summary: counts } = await summary(undefined);
    expect(counts.older_unfinished).toEqual({ retry: { messages: 1 } });
    expect(errorTexts()).toEqual([]);
  });

  it("has only those of the interface with a messageFilter", async () => {
    const older = [
      retried("AGorder", 5, { sender: "SHOP", headers: { Interface: "ORDERS" } }),
      retried("AGpayment", 9, { headers: { Interface: "PAYMENTS" } }),
    ];
    const byHeader = { messageFilter: { customHeader: { name: "Interface", value: "ORDERS" } } };
    for (const args of [{ messageFilter: { sender: "SHOP" } }, byHeader]) {
      const { summary: counts } = await summary({ runs: older }, args);
      expect(counts.older_unfinished).toMatchObject({ retry: { messages: 1, oldest: { message_guid: "AGorder" } } });
    }
    const { summary: counts, basis } = await summary({ runs: older, ignoresHeaderFilter: "in lists" }, byHeader);
    expect(counts.older_unfinished).toEqual({ retry: null });
    expect(basis.notes?.[0]).toMatch(/still in RETRY isn't known: NOT_AVAILABLE\.$/);
  });
});
