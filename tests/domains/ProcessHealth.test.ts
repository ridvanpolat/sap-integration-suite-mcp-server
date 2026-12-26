/**
 * tests/domains/ProcessHealth.test.ts
 *
 * When things happened in an integration flow, and what became of each message. A report reads one list for
 * a flow with few messages and asks for each status of one with many, so both ways are compared with the
 * same log. For what the reports claim about health see MessageDiagnostics.test.ts.
 */

import { afterEach, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { closed, problemsOf } from "../support/structured-results.js";
import {
  endOf,
  HOUR,
  NOW,
  runs,
  sapMessageLog,
  startOf,
  type MessageLogOptions,
  type Run,
} from "../support/sap-message-log.js";

const TOOL = "sap_cpi_get_process_health";
/** Up to this many messages are read as one list. */
const ONE_LIST = 200;

let h: ConnectedHarness | undefined;
let schema: Record<string, unknown>;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function tenant(options: MessageLogOptions) {
  if (!h) {
    h = await connectHarness(CHARACTERIZATION_ENV);
    freezeNondeterminism();
    const { tools } = await h.client.listTools();
    schema = closed(tools.find(({ name }) => name === TOOL)?.outputSchema ?? {});
  }
  h.recorder.respondWith(sapMessageLog(options));
}

interface Report {
  readonly verdict: string;
  readonly messages: Record<string, number>;
  readonly last_failure?: Record<string, unknown>;
  readonly newest_error?: Record<string, unknown>;
  readonly last_completed_at?: string;
}

async function health() {
  const result = await h!.client.callTool({ name: TOOL, arguments: { integrationFlowId: "acme_orders" } });
  // As it arrives at a client: without fields that hold `undefined`.
  const structured = JSON.parse(JSON.stringify(result.structuredContent)) as {
    item: Report;
    basis: { notes?: string[] };
  };
  expect(problemsOf(schema, structured)).toBeUndefined();
  const body = textOf(result);
  return { isError: result.isError === true, body, ...structured };
}

const requests = (part: string) =>
  h!.recorder.calls
    .filter(({ kind }) => kind === "api")
    .map(({ url }) => decodeURIComponent(new URL(url).pathname + new URL(url).search).replaceAll("+", " "))
    .filter((url) => url.includes(part));

const iso = (ms: number) => new Date(ms).toISOString();
/** A run that ended so long ago. Without an end it started then. */
const ended = (msAgo: number, run: Partial<Run> = {}): Run => {
  const ranMs = run.ranMs === undefined ? 1000 : run.ranMs;
  return { guid: `at${msAgo}`, ...run, ranMs, hoursAgo: (msAgo + (ranMs ?? 0)) / HOUR };
};

/** Enough other messages, all older, that SAP is asked for each status. */
const HISTORY = runs(ONE_LIST, { hoursAgo: 20 }, "old");
const ways: ReadonlyArray<[string, readonly Run[]]> = [
  ["few messages", []],
  ["many messages", HISTORY],
];

describe.each(ways)("a flow with %s", (_name, history) => {
  it("without an error has no newest error, and says when a message last completed", async () => {
    await tenant({ runs: [...history, ended(3 * HOUR), ended(5 * HOUR)] });
    const { item, body } = await health();
    expect(item).not.toHaveProperty("newest_error");
    expect(item).not.toHaveProperty("last_failure");
    expect(item.last_completed_at).toBe(iso(NOW - 3 * HOUR));
    const text = JSON.parse(body) as Record<string, unknown>;
    expect(text).not.toHaveProperty("newestError");
    expect(text["lastCompleted"]).toBe(iso(NOW - 3 * HOUR));
  });

  it("names a RETRY as its newest error although an older message failed", async () => {
    await tenant({
      runs: [
        ...history,
        ended(5 * HOUR, { guid: "AGfailed", status: "FAILED", error: "Mapping failed" }),
        ended(4 * HOUR),
        ended(2 * HOUR, { guid: "AGretry", status: "RETRY", error: "Timeout" }),
        ended(1 * HOUR),
        ended(0.5 * HOUR),
      ],
    });
    const { item, body } = await health();
    expect(item.newest_error).toEqual({
      message_guid: "AGretry",
      status: "RETRY",
      at: iso(NOW - 2 * HOUR),
      completed_since: 2,
    });
    // Unlike this one, which explains the verdict.
    expect(item.last_failure).toMatchObject({ message_guid: "AGfailed", status: "FAILED", at: iso(NOW - 5 * HOUR) });
    expect(item.last_completed_at).toBe(iso(NOW - 0.5 * HOUR));
    expect(JSON.parse(body)).toMatchObject({
      newestError: { messageGuid: "AGretry", status: "RETRY", at: iso(NOW - 2 * HOUR), completedSince: 2 },
      lastFailure: { messageGuid: "AGfailed" },
      lastCompleted: iso(NOW - 0.5 * HOUR),
    });
  });

  it("tells one failure before 100 deliveries from an outage that goes on", async () => {
    const failed = (msAgo: number) => ended(msAgo, { guid: "AGfailed", status: "FAILED", error: "Refused" });
    const delivered = Array.from({ length: 100 }, (_, n) => ended(HOUR + n * 60_000));
    await tenant({ runs: [...history, failed(19 * HOUR), ...delivered] });
    expect((await health()).item).toMatchObject({
      newest_error: { at: iso(NOW - 19 * HOUR), completed_since: 100 },
      last_completed_at: iso(NOW - HOUR),
    });

    await tenant({ runs: [...history, failed(60_000), ...delivered] });
    expect((await health()).item).toMatchObject({
      newest_error: { at: iso(NOW - 60_000), completed_since: 0 },
      last_completed_at: iso(NOW - HOUR),
    });
  });

  it("goes by the end of its messages, not by their start", async () => {
    await tenant({
      runs: [
        ...history,
        // Started first and failed last.
        ended(HOUR, { guid: "AGslow", status: "ESCALATED", ranMs: 9 * HOUR, error: "Escalated" }),
        ended(2 * HOUR, { guid: "AGquick", status: "FAILED", error: "Failed" }),
        // Started before both and completed after them.
        ended(0.5 * HOUR, { ranMs: 10 * HOUR }),
        ended(1.5 * HOUR),
      ],
    });
    expect((await health()).item).toMatchObject({
      newest_error: { message_guid: "AGslow", status: "ESCALATED", at: iso(NOW - HOUR), completed_since: 1 },
      last_completed_at: iso(NOW - 0.5 * HOUR),
    });
  });

  it("counts cancelled, discarded and abandoned messages one by one, and still together", async () => {
    const rest = (status: string, count: number) => runs(count, { status, hoursAgo: 2 });
    await tenant({ runs: [...history, ...runs(3), ...rest("DISCARDED", 4), ...rest("ABANDONED", 1)] });
    const messages = { failed: 0, retry: 0, escalated: 0, processing: 0, other: 5 };
    const split = { cancelled: 0, discarded: 4, abandoned: 1, total: history.length + 8 };
    const { item, body } = await health();
    expect(item.messages).toEqual({ completed: history.length + 3, ...messages, ...split });
    expect(JSON.parse(body)).toMatchObject({ messages: { ...messages, ...split } });
  });

  it("asks for them only when there are messages in another status, and doesn't show them otherwise", async () => {
    await tenant({ runs: [...history, ...runs(3), ...runs(1, { status: "PROCESSING" })] });
    const { item } = await health();
    expect(Object.keys(item.messages)).toEqual([
      ...["completed", "failed", "retry", "escalated", "processing", "total"],
    ]);
    expect(requests("CANCELLED")).toEqual([]);
  });

  it("counts a status that SAP adds one day with the others", async () => {
    await tenant({
      runs: [...history, ...runs(3), ...runs(2, { status: "PARKED" }), ...runs(1, { status: "CANCELLED" })],
    });
    expect((await health()).item.messages).toMatchObject({ other: 3, cancelled: 1, discarded: 0, abandoned: 0 });
  });

  it("gives no number of completed messages where the log keeps failures only", async () => {
    const failed = ended(2 * HOUR, { guid: "AGfailed", status: "FAILED", error: "Refused", level: "ERROR" });
    await tenant({ runs: [...history, failed, ended(HOUR, { level: "ERROR" })] });
    const { item, basis, body } = await health();
    expect(item.newest_error).toMatchObject({ message_guid: "AGfailed", completed_since: null });
    expect(JSON.parse(body)).toMatchObject({ newestError: { messageGuid: "AGfailed", completedSince: null } });
    expect(basis.notes?.[0]).toContain("How many succeeded isn't known");
  });

  it("asks for a number that SAP leaves out of a list, and takes nothing else for one", async () => {
    const log = {
      runs: [...history, ...runs(3), ended(5 * HOUR, { status: "FAILED", guid: "AGfailed", error: "Refused" })],
    };
    await tenant(log);
    const { item } = await health();
    expect(requests("/$count")).toEqual([]);

    for (const inlineCount of [null, "many"]) {
      await tenant({ ...log, inlineCount });
      expect((await health()).item).toEqual(item);
      expect(requests("/$count")).not.toEqual([]);
    }

    h!.recorder.respondWith(({ url }) =>
      url.pathname.includes("/MessageProcessingLogs") ? Response.json({ status: "ok" }) : undefined,
    );
    const failed = await health();
    expect(failed.isError).toBe(true);
    expect(failed.body).toMatch(/^\[UPSTREAM_INVALID_RESPONSE\] /);
  });
});

it("counts what completed after an error that is older than the latest messages, to the millisecond", async () => {
  const error = 2 * HOUR + 500;
  const sameSecond = [499, 100, 1, 0, -1, -400].map((before) => ended(error + before, { guid: `same${before}` }));
  await tenant({
    runs: [
      ended(error, { guid: "AGfailed", status: "FAILED", error: "Refused" }),
      ...sameSecond,
      ...runs(ONE_LIST + 30),
    ],
  });
  expect((await health()).item.newest_error).toMatchObject({ completed_since: ONE_LIST + 32 });
});

it("goes by the start of an error that SAP's log has no end for, wherever SAP lists it", async () => {
  const waiting = ended(3 * HOUR, { guid: "AGretry", status: "RETRY", ranMs: null, error: "Timeout" });
  await tenant({ runs: [waiting, ...runs(ONE_LIST + 30), ...runs(5, { hoursAgo: 4 }, "before")] });
  expect((await health()).item.newest_error).toEqual({
    message_guid: "AGretry",
    status: "RETRY",
    at: iso(NOW - 3 * HOUR),
    completed_since: ONE_LIST + 30,
  });
});

it("counts a cancelled message although a new one arrives between two requests", async () => {
  const before = [...runs(ONE_LIST + 30, { hoursAgo: 2 }), ended(HOUR, { status: "CANCELLED" })];
  await tenant({ runs: before });
  const [first, later] = [before, [...before, ended(0)]].map((all) => sapMessageLog({ runs: all }));
  h!.recorder.respondWith((request) =>
    (request.url.searchParams.get("$filter")?.includes("Status eq") ? later! : first!)(request),
  );
  const { item } = await health();
  const none = { failed: 0, retry: 0, escalated: 0, processing: 0, discarded: 0, abandoned: 0 };
  expect(item.messages).toEqual({ completed: ONE_LIST + 31, ...none, other: 1, cancelled: 1, total: ONE_LIST + 32 });
});

describe("a report on any log", () => {
  const ERRORS = ["FAILED", "ESCALATED", "RETRY"];
  const OTHERS = ["CANCELLED", "DISCARDED", "ABANDONED"];

  /** The same facts, worked out from what ran. */
  function factsOf(all: readonly Run[]) {
    const logged = all.filter((run) => startOf(run) >= NOW - 24 * HOUR);
    const inStatus = (...statuses: string[]) => logged.filter((run) => statuses.includes(run.status ?? "COMPLETED"));
    const latest = (found: readonly Run[]) => (found.length > 0 ? Math.max(...found.map(endOf)) : undefined);
    const newest = latest(inStatus(...ERRORS));
    const completed = latest(inStatus("COMPLETED"));
    const count = (...statuses: string[]) => inStatus(...statuses).length;
    return {
      messages: {
        completed: count("COMPLETED"),
        failed: count("FAILED"),
        retry: count("RETRY"),
        escalated: count("ESCALATED"),
        processing: count("PROCESSING"),
        ...(count(...OTHERS) > 0 && {
          other: count(...OTHERS),
          cancelled: count("CANCELLED"),
          discarded: count("DISCARDED"),
          abandoned: count("ABANDONED"),
        }),
        total: logged.length,
      },
      newestError: newest !== undefined && {
        at: iso(newest),
        completed_since: inStatus("COMPLETED").filter((run) => endOf(run) > newest).length,
      },
      lastCompleted: completed && iso(completed),
    };
  }

  /** Close together, so that many end in the same second; some started before the window. */
  const time = fc.record({
    msAgo: fc.integer({ min: 1, max: 30_000 }),
    ranMs: fc.oneof({ weight: 9, arbitrary: fc.integer({ min: 0, max: 5_000 }) }, fc.constant(25 * HOUR)),
  });
  const status = fc.constantFrom(...ERRORS, "PROCESSING", ...OTHERS);
  const rest = fc.array(fc.record({ time, status, hasEnd: fc.boolean() }), { maxLength: 12 });

  it.each([
    ["few", [0, 2, 60, ONE_LIST - 12]],
    ["many", [ONE_LIST + 50, ONE_LIST + 150]],
  ])("says what is in it: %s messages", async (size, lengths) => {
    const completed = fc
      .constantFrom(...lengths)
      .chain((length) => fc.array(time, { minLength: length, maxLength: length }));
    await fc.assert(
      fc.asyncProperty(completed, rest, async (delivered, others) => {
        const all = [
          ...delivered.map(({ msAgo, ranMs }) => ({ msAgo, ranMs, status: "COMPLETED" })),
          ...others.map(({ time, status, hasEnd }) => ({ ...time, ranMs: hasEnd ? time.ranMs : null, status })),
        ].map(({ msAgo, ranMs, status }, n) => ended(msAgo, { guid: `AG${n}`, ranMs, status }));
        await tenant({ runs: all });
        const facts = factsOf(all);
        fc.pre(facts.messages.total > ONE_LIST === (size === "many"));

        const { item } = await health();
        expect(item.messages).toEqual(facts.messages);
        expect(item.last_completed_at).toEqual(facts.lastCompleted);
        const { message_guid: guid, status, ...newest } = item.newest_error ?? {};
        expect(item.newest_error ? newest : false).toEqual(facts.newestError);
        if (!facts.newestError) return;
        const named = all.find((run) => run.guid === guid);
        expect([named?.status, named && iso(endOf(named))]).toEqual([status, facts.newestError.at]);
      }),
      { numRuns: 30, seed: 20_261_226 },
    );
  });
});
