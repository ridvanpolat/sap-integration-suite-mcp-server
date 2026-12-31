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
  ended,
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
  readonly errors_since_last_completed?: number | null;
  readonly oldest_processing?: { readonly message_guid?: string; readonly started_at: string };
  readonly older_unfinished: Readonly<Record<string, { readonly messages: number; readonly oldest?: unknown } | null>>;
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

  it("claims nothing about successes after an error where the log keeps failures only", async () => {
    const failed = ended(2 * HOUR, { guid: "AGfailed", status: "FAILED", error: "Refused", level: "ERROR" });
    // The flow works: SAP's log doesn't hold the second one, so the first would pass for the last success.
    await tenant({ runs: [...history, ended(9 * HOUR), failed, ended(HOUR, { level: "ERROR" })] });
    const { item, basis, body } = await health();
    expect(item.newest_error).toMatchObject({ message_guid: "AGfailed", completed_since: null });
    expect(item).not.toHaveProperty("last_completed_at");
    const text = JSON.parse(body) as Record<string, unknown>;
    expect(text).toMatchObject({ newestError: { messageGuid: "AGfailed", completedSince: null } });
    expect(text).not.toHaveProperty("lastCompleted");
    expect(basis.notes?.[0]).toContain("How many succeeded isn't known");

    // A success after the error is a fact, however many are missing.
    await tenant({ runs: [...history, failed, ended(HOUR)] });
    expect((await health()).item).toMatchObject({
      newest_error: { completed_since: null },
      last_completed_at: iso(NOW - HOUR),
    });
  });

  it("goes by the log level of the newest error, not of older ones", async () => {
    const failed = (msAgo: number, level: string | null) =>
      ended(msAgo, { guid: `AGfailed${msAgo}`, status: "FAILED", error: "Refused", level });
    for (const level of ["INFO", "debug"]) {
      await tenant({ runs: [...history, failed(9 * HOUR, "ERROR"), failed(3 * HOUR, level), ended(HOUR)] });
      expect((await health()).item).toMatchObject({
        failure_rate: null,
        newest_error: { at: iso(NOW - 3 * HOUR), completed_since: 1 },
        last_completed_at: iso(NOW - HOUR),
      });
    }
    // One without a level is judged by the rest of the log.
    await tenant({ runs: [...history, ended(9 * HOUR), failed(3 * HOUR, null)] });
    expect((await health()).item).toMatchObject({ newest_error: { completed_since: 0 } });
    await tenant({ runs: [...history, ended(9 * HOUR), failed(8 * HOUR, "ERROR"), failed(3 * HOUR, null)] });
    const { item } = await health();
    expect(item).toMatchObject({ newest_error: { completed_since: null } });
    expect(item).not.toHaveProperty("last_completed_at");
  });

  it("asks for a number that a list leaves out or disproves", async () => {
    const log = {
      runs: [...history, ...runs(3), ended(5 * HOUR, { status: "FAILED", guid: "AGfailed", error: "Refused" })],
    };
    await tenant(log);
    const { item } = await health();
    expect(requests("/$count")).toEqual([]);

    for (const inlineCount of [null, "many", "", "0"]) {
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

it("doesn't take the number of a full list for all there are", async () => {
  // SAP's API definition says "retrieved entries". If a tenant counted those, the older failures would go unnoticed.
  const failed = runs(300, { status: "FAILED", hoursAgo: 20, error: "Refused" });
  const log = { runs: [...runs(1200), ...failed, ...runs(1, { status: "PROCESSING" })] };
  await tenant(log);
  const { item } = await health();
  expect(item).toMatchObject({ verdict: "degraded", messages: { failed: 300, processing: 1, total: 1501 } });
  expect(requests("/$count")).toEqual([]);
  await tenant({ ...log, inlineCount: String });
  expect((await health()).item).toEqual(item);
});

it.each([false, true])(
  "counts what completed after an error that is older than the latest messages, to the millisecond (SAP compares whole seconds: %s)",
  async (wholeSeconds) => {
    const error = 2 * HOUR + 500;
    const sameSecond = [499, 100, 1, 0, -1, -400].map((before) => ended(error + before, { guid: `same${before}` }));
    await tenant({
      runs: [
        ended(error, { guid: "AGfailed", status: "FAILED", error: "Refused" }),
        ...sameSecond,
        ...runs(ONE_LIST + 30),
        // These ended later as well, but nothing was delivered.
        ...runs(3, { status: "DISCARDED" }),
      ],
      wholeSeconds,
    });
    expect((await health()).item.newest_error).toMatchObject({ completed_since: ONE_LIST + 32 });
  },
);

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

it.each([7, 150, 250])("names the newest of %i errors without an end, however SAP sorts them", async (count) => {
  // SAP's list has the oldest of them first.
  const retries = runs(count, { status: "RETRY", ranMs: null, error: "Timeout" });
  const delivered = runs(5, { hoursAgo: 1 + (count - 3) / 1000 }, "between");
  await tenant({ runs: [...runs(20, { hoursAgo: 20 }), ...delivered, ...retries] });
  const { item } = await health();
  const at = iso(NOW - HOUR);
  expect(item.newest_error).toEqual({ message_guid: "RETRY0", status: "RETRY", at, completed_since: 0 });
  expect(item.last_failure).toMatchObject({ message_guid: "RETRY0", at });
});

describe("messages that arrive while a report is made", () => {
  const LATEST = runs(ONE_LIST + 30, { hoursAgo: 2 });
  const NONE = { failed: 0, retry: 0, escalated: 0, processing: 0, discarded: 0, abandoned: 0 };

  // Others in process don't show that a message has arrived. SAP doesn't say where the list has them. If they come
  // first, it can be full of them.
  describe.each([3, ONE_LIST + 10])("with %i others in process", (processing) => {
    const waiting = Array.from({ length: processing }, (_, n) =>
      ended(5 * HOUR, { guid: `waiting${n}`, status: "PROCESSING", ranMs: null }),
    );
    it.each<[string, Partial<Run>]>([
      ["completed", {}],
      ["failed", { status: "FAILED" }],
      ["retry", { status: "RETRY", ranMs: null }],
      ["processing", { status: "PROCESSING", ranMs: null }],
    ])("don't hide a cancelled one, wherever that stands: %s", async (count, arrived) => {
      for (const withoutEnd of ["first", "last"] as const) {
        for (const hoursAgo of [1, 20]) {
          const before = [...LATEST, ...waiting, ended(hoursAgo * HOUR, { status: "CANCELLED" })];
          await tenant({ runs: before, arriving: [ended(0, { guid: "AGnew", ...arrived })], withoutEnd });
          const messages: Record<string, number> = { completed: LATEST.length, ...NONE, processing };
          messages[count]! += 1;
          const total = before.length + 1;
          expect((await health()).item.messages).toEqual({ ...messages, other: 1, cancelled: 1, total });
        }
      }
    });
  });

  it("don't hide it either when the log shows one late, after others that ended later", async () => {
    const before = [...LATEST, ended(20 * HOUR, { status: "CANCELLED" })];
    await tenant({ runs: before, arriving: [ended(2 * HOUR + 5_000, { guid: "AGlate" })] });
    expect((await health()).item.messages).toMatchObject({ completed: ONE_LIST + 31, other: 1, cancelled: 1 });
  });

  it("don't hide it either when one is tried again and counts twice, while a later one is in process", async () => {
    const later = ended(HOUR, { guid: "AGlater", status: "PROCESSING", ranMs: null });
    const log = (status: string) => {
      const triedAgain = ended(3 * HOUR, { guid: "AGagain", status, ranMs: null });
      return sapMessageLog({ runs: [...LATEST, later, triedAgain, ended(20 * HOUR, { status: "CANCELLED" })] });
    };
    await tenant({});
    const [first, afterwards] = [log("RETRY"), log("PROCESSING")];
    h!.recorder.respondWith((request) =>
      (request.url.searchParams.get("$filter")?.includes("Status eq 'PROCESSING'") ? afterwards : first)(request),
    );
    expect((await health()).item.messages).toMatchObject({ retry: 1, processing: 2, other: 1, cancelled: 1 });
  });

  it("count as completed since the newest error if they were in process at first", async () => {
    const failed = ended(60_000, { guid: "AGfailed", status: "FAILED", error: "Refused" });
    const inProcess = ended(HOUR, { guid: "AGmoving", status: "PROCESSING", ranMs: null });
    const completed = { ...inProcess, status: "COMPLETED", ranMs: HOUR };
    await tenant({});
    const [first, later] = [inProcess, completed].map((run) => sapMessageLog({ runs: [...LATEST, failed, run] }));
    h!.recorder.respondWith((request) =>
      (request.url.searchParams.get("$filter")?.includes("Status eq 'COMPLETED'") ? later! : first!)(request),
    );
    expect((await health()).item).toMatchObject({ newest_error: { completed_since: 1 }, last_completed_at: iso(NOW) });
  });

  it("don't hide one that the first list shows, when an older message turns up late", async () => {
    const before = [...LATEST, ended(HOUR, { status: "CANCELLED" })];
    const late = ended(5 * HOUR, { guid: "AGlate", status: "PROCESSING", ranMs: null });
    await tenant({ runs: before, arriving: [late], withoutEnd: "last" });
    expect((await health()).item.messages).toMatchObject({ processing: 1, other: 1, cancelled: 1 });
  });

  it("don't hide it either when one completes that was in process before", async () => {
    const before = [...LATEST, ended(20 * HOUR, { status: "CANCELLED" })];
    const inProcess = ended(HOUR, { guid: "AGmoving", status: "PROCESSING", ranMs: null });
    await tenant({ runs: before });
    // The one answer says that it is in process, the next one that it has completed.
    const [first, later] = [inProcess, { ...inProcess, status: "COMPLETED", ranMs: HOUR }].map((run) =>
      sapMessageLog({ runs: [...before, run] }),
    );
    h!.recorder.respondWith((request) =>
      (request.url.searchParams.get("$filter")?.includes("Status eq 'COMPLETED'") ? later! : first!)(request),
    );
    expect((await health()).item.messages).toMatchObject({ completed: ONE_LIST + 31, other: 1, cancelled: 1 });
  });

  it("take no requests for other statuses as long as none arrives", async () => {
    const waiting = runs(3, { status: "PROCESSING", ranMs: null, hoursAgo: 5 });
    for (const withoutEnd of ["first", "last"] as const) {
      await tenant({ runs: [...LATEST, ...waiting], withoutEnd });
      expect((await health()).item.messages).toEqual({
        ...{ completed: ONE_LIST + 30, failed: 0, retry: 0, escalated: 0, processing: 3, total: ONE_LIST + 33 },
      });
    }
    expect(requests("CANCELLED")).toEqual([]);
  });

  it("count as completed since the newest error when they are named as the last success", async () => {
    const failed = ended(60_000, { guid: "AGfailed", status: "FAILED", error: "Refused" });
    await tenant({ runs: [...LATEST, failed], arriving: [ended(0)] });
    expect((await health()).item).toMatchObject({
      newest_error: { at: iso(NOW - 60_000), completed_since: 1 },
      last_completed_at: iso(NOW),
    });
  });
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
    const processing = inStatus("PROCESSING").map(startOf);
    const count = (...statuses: string[]) => inStatus(...statuses).length;
    const older = (status: string) => {
      const found = all.filter((run) => startOf(run) < NOW - 24 * HOUR && run.status === status);
      return { messages: found.length, since: found.length > 0 ? iso(Math.min(...found.map(startOf))) : undefined };
    };
    const mostSerious = latest(inStatus(...ERRORS.filter((status) => count(status) > 0).slice(0, 1)));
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
      lastFailure: mostSerious && iso(mostSerious),
      lastCompleted: completed && iso(completed),
      errorsSince:
        newest === undefined ? undefined : inStatus(...ERRORS).filter((run) => endOf(run) > (completed ?? 0)).length,
      processingSince: processing.length > 0 ? iso(Math.min(...processing)) : undefined,
      older: { retry: older("RETRY"), processing: older("PROCESSING") },
    };
  }

  /** Close together, so that many end in the same second; some started before the window. */
  const time = fc.record({
    msAgo: fc.integer({ min: 1, max: 30_000 }),
    ranMs: fc.oneof({ weight: 9, arbitrary: fc.integer({ min: 0, max: 5_000 }) }, fc.constant(25 * HOUR)),
  });
  const status = fc.constantFrom(...ERRORS, "PROCESSING", ...OTHERS);
  const rest = fc.array(fc.record({ time, status, hasEnd: fc.boolean() }), { maxLength: 12 });
  // Where SAP doesn't document what it does.
  const behaviour = fc.record({ withoutEnd: fc.constantFrom("first", "last"), wholeSeconds: fc.boolean() });

  async function expectFacts(all: readonly Run[], sap: MessageLogOptions) {
    await tenant({ runs: all, ...sap });
    const facts = factsOf(all);
    const { item } = await health();
    expect(item.messages).toEqual(facts.messages);
    expect(item.last_failure?.["at"]).toEqual(facts.lastFailure);
    expect(item.last_completed_at).toEqual(facts.lastCompleted);
    expect(item.errors_since_last_completed).toEqual(facts.errorsSince);
    expect(item.oldest_processing?.started_at).toEqual(facts.processingSince);
    for (const [status, { messages, since }] of Object.entries(facts.older)) {
      const oldest = since === undefined ? {} : { oldest: expect.objectContaining({ started_at: since }) as unknown };
      expect(item.older_unfinished[status]).toEqual({ messages, ...oldest });
    }
    const { message_guid: guid, status, ...newest } = item.newest_error ?? {};
    expect(item.newest_error ? newest : false).toEqual(facts.newestError);
    if (!facts.newestError) return;
    const named = all.find((run) => run.guid === guid);
    expect([named?.status, named && iso(endOf(named))]).toEqual([status, facts.newestError.at]);
  }

  it.each([
    ["few", [0, 2, 60, ONE_LIST - 12]],
    ["many", [ONE_LIST + 50, ONE_LIST + 150]],
  ])("says what is in it: %s messages", async (size, lengths) => {
    const completed = fc
      .constantFrom(...lengths)
      .chain((length) => fc.array(time, { minLength: length, maxLength: length }));
    await fc.assert(
      fc.asyncProperty(completed, rest, behaviour, async (delivered, others, sap) => {
        const all = [
          ...delivered.map(({ msAgo, ranMs }) => ({ msAgo, ranMs, status: "COMPLETED" })),
          ...others.map(({ time, status, hasEnd }) => ({ ...time, ranMs: hasEnd ? time.ranMs : null, status })),
        ].map(({ msAgo, ranMs, status }, n) => ended(msAgo, { guid: `AG${n}`, ranMs, status }));
        fc.pre(factsOf(all).messages.total > ONE_LIST === (size === "many"));
        await expectFacts(all, sap);
      }),
      { numRuns: 30, seed: 20_261_226 },
    );
  });

  it("says what is in it: a long outage", async () => {
    /** So many in one status. All have an end or none has, because a list that is full of one kind hides the other. */
    const inStatus = (status: string, counts: readonly number[], end: fc.Arbitrary<boolean>) =>
      fc
        .tuple(fc.constantFrom(...counts), end)
        .chain(([length, hasEnd]) =>
          fc
            .array(time, { minLength: length, maxLength: length })
            .map((times) => times.map((each) => ({ ...each, status, ranMs: hasEnd ? each.ranMs : null }))),
        );
    const completed = inStatus("COMPLETED", [0, 1, ONE_LIST + 50], fc.constant(true));
    const failures = ERRORS.map((status) => inStatus(status, [0, 3, 99, 100, 101, 250], fc.boolean()));
    const waiting = inStatus("PROCESSING", [0, 20, 21, 60], fc.constant(false));
    /** How long nothing has completed. */
    const quiet = fc.constantFrom(0, 15_000, 60_000);
    const numbers = fc.constantFrom<MessageLogOptions>({}, { inlineCount: null }, { inlineCount: String });
    await fc.assert(
      fc.asyncProperty(completed, fc.tuple(...failures, waiting), quiet, behaviour, numbers, async (...drawn) => {
        const [delivered, others, quietFor, sap, counts] = drawn;
        const all = [...delivered.map((run) => ({ ...run, msAgo: run.msAgo + quietFor })), ...others.flat()].map(
          ({ msAgo, ranMs, status }, n) => ended(msAgo, { guid: `AG${n}`, ranMs, status }),
        );
        await expectFacts(all, { ...sap, ...counts });
      }),
      { numRuns: 40, seed: 20_261_227 },
    );
  });
});
