/**
 * tests/domains/FailingNow.test.ts
 *
 * Whether an integration flow fails or hangs now: how many messages had an error since the last success, and
 * when the oldest message in process started. ProcessHealth.test.ts compares whole reports with any log.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { closed, problemsOf } from "../support/structured-results.js";
import { ended, HOUR, NOW, runs, sapMessageLog, type MessageLogOptions, type Run } from "../support/sap-message-log.js";

const TOOL = "sap_cpi_get_process_health";
/** Up to this many messages are read as one list. */
const ONE_LIST = 200;
const MINUTE = 60_000;

let h: ConnectedHarness;
let schema: Record<string, unknown>;

beforeAll(async () => {
  h = await connectHarness(CHARACTERIZATION_ENV);
  const { tools } = await h.client.listTools();
  schema = closed(tools.find(({ name }) => name === TOOL)?.outputSchema ?? {});
});
beforeEach(freezeNondeterminism);
afterAll(() => h.close());

interface Item {
  readonly verdict: string;
  readonly messages: Record<string, number>;
  readonly failure_rate: number | null;
  readonly newest_error?: Record<string, unknown>;
  readonly errors_since_last_completed?: number | null;
  readonly last_completed_at?: string;
  readonly oldest_processing?: unknown;
}

/** The report about a log, in both forms. */
async function health(log: MessageLogOptions | undefined, args: Record<string, unknown> = {}) {
  if (log) h.recorder.respondWith(sapMessageLog(log));
  h.recorder.calls.length = 0;
  const result = await h.client.callTool({ name: TOOL, arguments: { integrationFlowId: "acme_orders", ...args } });
  const structured = JSON.parse(JSON.stringify(result.structuredContent)) as {
    item: Item;
    basis: { log_levels?: string[]; notes?: string[] };
  };
  expect(problemsOf(schema, structured)).toBeUndefined();
  return { ...structured, text: JSON.parse(textOf(result)) as Record<string, unknown> };
}

/** The report about a log that changes after the first list has been read. */
function healthOfChanging(before: readonly Run[], after: readonly Run[], options: MessageLogOptions = {}) {
  const [first, later] = [before, after].map((all) => sapMessageLog({ ...options, runs: all }));
  h.recorder.respondWith((request) =>
    (request.url.searchParams.get("$filter")?.includes("Status eq") ? later! : first!)(request),
  );
  return health(undefined);
}

const requests = (part: string) =>
  h.recorder.calls
    .map(({ url }) => decodeURIComponent(new URL(url).search).replaceAll("+", " "))
    .filter((query) => query.includes(part));

/** What SAP was asked for the oldest message in process. For those from before the window see OlderMessages.test.ts. */
const oldestAsked = () => requests("$orderby=LogStart&").filter((query) => !query.includes("LogStart lt "));

const iso = (ms: number) => new Date(ms).toISOString();
const every = (count: number, run: (n: number) => Run) => Array.from({ length: count }, (_, n) => run(n));
/** Messages that ended one after the other, a second apart, the last one so long ago. */
const each = (count: number, msAgo: number, run: Partial<Run> = {}, name = run.status ?? "ok") =>
  every(count, (n) => ended(msAgo + n * 1000, { ...run, guid: `${name}${msAgo}-${n}` }));
const failed = (count: number, msAgo: number, run: Partial<Run> = {}) =>
  each(count, msAgo, { status: "FAILED", error: "Refused", ...run });

/** Enough other messages, all older, that SAP is asked for each status. */
const HISTORY = runs(ONE_LIST, { hoursAgo: 20 }, "old");
const ways: ReadonlyArray<[string, readonly Run[]]> = [
  ["few messages", []],
  ["many messages", HISTORY],
];

describe.each(ways)("errors since the last success, in a flow with %s", (_name, history) => {
  it("tell a flow that fails now from one that failed this morning", async () => {
    // The same numbers of the same day.
    const now = await health({ runs: [...history, ...each(100, 9 * HOUR), ...failed(20, 10 * MINUTE)] });
    expect(now.item).toMatchObject({
      verdict: "degraded",
      messages: { failed: 20 },
      last_completed_at: iso(NOW - 9 * HOUR),
      errors_since_last_completed: 20,
    });
    expect(now.text).toMatchObject({ errorsSinceLastCompleted: 20 });

    const before = await health({ runs: [...history, ...failed(20, 9 * HOUR), ...each(100, 10 * MINUTE)] });
    expect(before.item).toMatchObject({ messages: { failed: 20 }, errors_since_last_completed: 0 });
    expect(before.text).toMatchObject({ errorsSinceLastCompleted: 0 });
  });

  it("count all three statuses, each message by the time it ended", async () => {
    const success = 2 * HOUR;
    const one = (msAgo: number, status: string, run: Partial<Run> = {}) =>
      ended(msAgo, { guid: `${status}${msAgo}`, status, error: "Refused", ...run });
    const { item } = await health({
      runs: [
        ...history,
        ended(success),
        one(success + 1, "FAILED"),
        one(success, "FAILED"),
        one(success - 1, "FAILED"),
        // Started before the success.
        one(HOUR, "ESCALATED", { ranMs: 5 * HOUR }),
        // SAP's log has no end for these: their start counts.
        one(HOUR, "RETRY", { ranMs: null }),
        one(3 * HOUR, "RETRY", { ranMs: null }),
        // No errors.
        one(HOUR, "CANCELLED"),
        one(HOUR, "PROCESSING", { ranMs: null }),
      ],
    });
    expect(item.errors_since_last_completed).toBe(3);
  });

  it("aren't named without an error", async () => {
    const { item, text } = await health({ runs: [...history, ...each(3, HOUR)] });
    expect(item).not.toHaveProperty("errors_since_last_completed");
    expect(text).not.toHaveProperty("errorsSinceLastCompleted");
  });

  it("aren't known where SAP's log keeps failures only, unless a success came later", async () => {
    const quiet = failed(5, HOUR, { level: "ERROR" });
    const { item, text } = await health({ runs: [...history, ...quiet] });
    expect(item.errors_since_last_completed).toBeNull();
    expect(item).not.toHaveProperty("last_completed_at");
    expect(text).toMatchObject({ errorsSinceLastCompleted: null });

    const later = await health({ runs: [...history, ...quiet, ended(MINUTE)] });
    expect(later.item).toMatchObject({
      errors_since_last_completed: 0,
      last_completed_at: iso(NOW - MINUTE),
    });
  });

  it("aren't known either if only older ones come from such a time", async () => {
    // Whatever was delivered between the 40 left no trace.
    const quiet = failed(40, 5 * HOUR, { level: "ERROR" });
    const before = [...history, ...each(3, 13 * HOUR), ...quiet];
    const { item, basis, text } = await health({ runs: [...before, ...failed(1, 4 * HOUR)] });
    expect(item).toMatchObject({ newest_error: { completed_since: 0 }, errors_since_last_completed: null });
    expect(item).not.toHaveProperty("last_completed_at");
    expect(text).toMatchObject({ errorsSinceLastCompleted: null });
    expect(text).not.toHaveProperty("lastCompleted");
    expect(basis.notes?.[0]).toContain("How many succeeded isn't known");

    // They don't matter any more once a message has completed.
    const later = await health({ runs: [...before, ended(HOUR), ...failed(2, MINUTE)] });
    expect(later.item).toMatchObject({ errors_since_last_completed: 2, last_completed_at: iso(NOW - HOUR) });
  });

  it.each([
    ["INFO", 0],
    ["ERROR", null],
  ])("don't include one that ended in the same millisecond (log level %s)", async (level, completedSince) => {
    const { item } = await health({ runs: [...history, ended(HOUR), ...failed(1, HOUR, { level })] });
    expect(item).toMatchObject({
      newest_error: { completed_since: completedSince },
      last_completed_at: iso(NOW - HOUR),
      errors_since_last_completed: 0,
    });
  });
});

describe("errors since the last success", () => {
  it("count what ended after it and started before, also where others have no end", async () => {
    // Asking SAP for those that started after it finds the open ones only.
    const slow = each(120, HOUR, { status: "RETRY", ranMs: 5 * HOUR }, "slow");
    const open = each(30, HOUR, { status: "RETRY", ranMs: null }, "open");
    const { item } = await health({ runs: [...HISTORY, ended(3 * HOUR), ...slow, ...open] });
    expect(item.errors_since_last_completed).toBe(150);
  });

  it.each([7, ONE_LIST + 50])("are all of the window if none completed: %i", async (count) => {
    const waiting = each(2, HOUR, { status: "RETRY", error: "Timeout" });
    const { item } = await health({ runs: [ended(30 * HOUR), ...failed(count, HOUR), ...waiting] });
    expect(item).not.toHaveProperty("last_completed_at");
    expect(item.errors_since_last_completed).toBe(count + 2);
    expect(requests("ge datetime'")).toHaveLength(requests("LogStart ge").length);
  });

  describe.each([false, true])("of a long outage (SAP compares whole seconds: %s)", (wholeSeconds) => {
    // In the second of the last success, on both sides of it.
    const success = 3 * HOUR + 500;
    const sameSecond = [499, 1, 0, -1, -400].map((before) =>
      ended(success + before, { guid: `same${before}`, status: "FAILED", error: "Refused" }),
    );
    const log = (failures: number, retries: Run[] = []): MessageLogOptions => ({
      runs: [...HISTORY, ended(success), ...sameSecond, ...failed(failures, MINUTE), ...retries],
      wholeSeconds,
    });

    it("are counted from the lists as long as these reach back", async () => {
      expect((await health(log(150))).item.errors_since_last_completed).toBe(152);
      expect(requests("LogEnd ge")).toEqual([]);
    });

    it("are asked for when there are more, with one request for each status", async () => {
      expect((await health(log(450))).item.errors_since_last_completed).toBe(452);
      expect(requests("LogEnd ge")).toEqual([expect.stringContaining("Status eq 'FAILED'")]);

      const escalated = each(130, HOUR, { status: "ESCALATED", error: "Escalated" });
      const few = each(20, HOUR, { status: "RETRY", error: "Timeout" });
      expect((await health(log(450, [...escalated, ...few]))).item.errors_since_last_completed).toBe(452 + 150);
      expect(requests("LogEnd ge")).toHaveLength(2);
    });

    it.each(["first", "last"] as const)(
      "count by their start if SAP's log has no end (listed %s)",
      async (withoutEnd) => {
        const waiting = (count: number, msAgo: number) => each(count, msAgo, { status: "RETRY", ranMs: null }, "retry");
        const retries = [...waiting(320, MINUTE), ...waiting(40, 5 * HOUR)];
        const { item } = await health({ ...log(0, retries), withoutEnd });
        expect(item.errors_since_last_completed).toBe(322);
      },
    );

    it("count the few without an end that SAP lists before the others", async () => {
      // Half of the others started before the last success, so that their start says nothing.
      const failures = [...failed(150, MINUTE), ...failed(150, 2 * MINUTE, { ranMs: 4 * HOUR })];
      const lost = [MINUTE, 2 * HOUR, 5 * HOUR].map((msAgo) => ended(msAgo, { status: "FAILED", ranMs: null }));
      const all = { ...log(0), runs: [...HISTORY, ended(success), ...sameSecond, ...failures, ...lost] };
      expect((await health({ ...all, withoutEnd: "first" })).item.errors_since_last_completed).toBe(300 + 2 + 2);
    });

    it("count the few with an end that SAP lists before the others", async () => {
      const waiting = each(320, MINUTE, { status: "RETRY", ranMs: null });
      // One of them started in the second of the last success, just before it.
      const done = [4 * HOUR, 1000, 2 * HOUR + 700].map((ranMs, n) => ended(HOUR + n, { status: "RETRY", ranMs }));
      const older = ended(5 * HOUR, { status: "RETRY" });
      const { item } = await health({ ...log(0, [...waiting, ...done, older]), withoutEnd: "last" });
      expect(item.errors_since_last_completed).toBe(320 + 3 + 2);
    });
  });

  it.each(["first", "last"] as const)(
    "count from the newest success, if SAP's log has no end for older ones (listed %s)",
    async (withoutEnd) => {
      for (const open of [1, 30]) {
        const lost = each(open, 19 * HOUR, { ranMs: null });
        const log = { runs: [...HISTORY, ...lost, ...each(50, MINUTE), ...failed(5, 5 * HOUR)], withoutEnd };
        expect((await health(log)).item).toMatchObject({
          newest_error: { at: iso(NOW - 5 * HOUR), completed_since: 50 },
          last_completed_at: iso(NOW - MINUTE),
          errors_since_last_completed: 0,
        });
      }
    },
  );

  it("count those without an end that only the first list has", async () => {
    const waiting = each(100, 10 * MINUTE, { status: "PROCESSING", ranMs: null }, "waiting");
    const open = each(5, 2 * HOUR, { status: "RETRY", ranMs: null }, "open");
    const runs = [...each(10, 3 * HOUR), ...each(120, HOUR, { status: "RETRY" }), ...open, ...waiting];
    expect((await health({ runs, withoutEnd: "last" })).item.errors_since_last_completed).toBe(125);
  });

  it("are all counted if SAP sorts its lists by whole seconds", async () => {
    const inOneSecond = Array.from({ length: 150 }, (_, n) => ended(4_001 + n * 6, { status: "FAILED" }));
    const before = Array.from({ length: 100 }, (_, n) => ended(10_000 + n));
    const { item } = await health({ runs: [...inOneSecond, ...before], sortsWholeSeconds: true });
    expect(item.errors_since_last_completed).toBe(150);
  });

  it("are null for a reason that the report names, also if the lists don't have it", async () => {
    // SAP lists the oldest of those without an end first.
    const waiting = (count: number, msAgo: number, level: string) =>
      each(count, msAgo, { status: "RETRY", ranMs: null, level }, level);
    const { item, basis } = await health({
      runs: [...HISTORY, ...waiting(120, 2 * HOUR, "INFO"), ...waiting(30, MINUTE, "ERROR")],
    });
    expect(item).toMatchObject({
      failure_rate: null,
      newest_error: { completed_since: null },
      errors_since_last_completed: null,
    });
    expect(basis.log_levels).toEqual(["ERROR", "INFO"]);
    expect(basis.notes).toEqual([expect.stringContaining("How many succeeded isn't known")]);
  });

  describe("while messages change their status", () => {
    const retries = (count: number, msAgo: number) => each(count, msAgo, { status: "RETRY", error: "Timeout" });
    /** The same log, after these have become something else. */
    const changed = (log: readonly Run[], moving: readonly Run[], run: Partial<Run>) =>
      log.map((entry) => (moving.includes(entry) ? { ...entry, ...run } : entry));

    it.each<[string, Partial<Run>, Record<string, number>, number]>([
      ["fail in the end", { status: "FAILED", ranMs: HOUR }, { failed: 30, retry: 120 }, 150],
      ["are tried again", { status: "PROCESSING", ranMs: null }, { retry: 120, processing: 30 }, 120],
    ])("have each of them once when some %s", async (_what, run, messages, count) => {
      const waiting = retries(150, HOUR);
      const before = [...HISTORY, ...waiting];
      // The oldest, which aren't among the latest hundred.
      const { item } = await healthOfChanging(before, changed(before, waiting.slice(-30), run));
      expect(item).toMatchObject({ messages, errors_since_last_completed: count });
    });

    it("leave out those that were in the first list and should be in a later one", async () => {
      const waiting = retries(110, HOUR);
      const before = [...HISTORY, ...retries(40, 5 * HOUR), ended(3 * HOUR), ...waiting];
      const after = changed(before, waiting.slice(0, 5), { status: "PROCESSING", ranMs: null });
      const { item } = await healthOfChanging(before, after);
      expect(item).toMatchObject({ messages: { retry: 145 }, errors_since_last_completed: 105 });
    });

    it("aren't more than the messages of a status that SAP counts after it has listed them", async () => {
      const waiting = retries(5, HOUR);
      const before = [...HISTORY, ...waiting];
      const after = changed(before, waiting.slice(0, 2), { status: "PROCESSING", ranMs: null });
      const [listed, counted] = [before, after].map((all) => sapMessageLog({ runs: all, inlineCount: null }));
      h.recorder.respondWith((request) => (request.url.pathname.endsWith("/$count") ? counted! : listed!)(request));
      const { item } = await health(undefined);
      expect(item).toMatchObject({ messages: { retry: 5 }, errors_since_last_completed: 5 });
    });

    it("are never more than the errors that the report counts", async () => {
      const status = fc.constantFrom("RETRY", "FAILED", "PROCESSING", "COMPLETED");
      const group = fc.record({
        count: fc.integer({ min: 1, max: 40 }),
        status,
        next: status,
        msAgo: fc.nat(2 * HOUR),
      });
      // Too many for one list, and few enough that the first list reaches back to the last success.
      const staying = { count: 120, status: "RETRY", next: "RETRY", msAgo: HOUR };
      await fc.assert(
        fc.asyncProperty(fc.array(group, { minLength: 1, maxLength: 3 }), async (groups) => {
          const as = (which: "status" | "next") =>
            [staying, ...groups].flatMap(({ count, msAgo, ...group }, n) =>
              each(count, msAgo, { status: group[which], ranMs: group[which] === "PROCESSING" ? null : 1000 }, `${n}`),
            );
          const { item } = await healthOfChanging([...HISTORY, ...as("status")], [...HISTORY, ...as("next")]);
          const { failed, escalated, retry } = item.messages;
          expect(item.errors_since_last_completed ?? 0).toBeLessThanOrEqual(failed! + escalated! + retry!);
        }),
        { numRuns: 60, seed: 20_261_227 },
      );
    });
  });

  it("are never more than there are errors, whatever arrives during the call", async () => {
    const before = [...HISTORY, ...failed(300, HOUR)];
    const [first, later] = [before, [...before, ...failed(9, 0)]].map((all) => sapMessageLog({ runs: all }));
    h.recorder.respondWith((request) =>
      (request.url.searchParams.get("$filter")?.includes("LogEnd ge") ? later! : first!)(request),
    );
    expect((await health(undefined)).item).toMatchObject({
      messages: { failed: 300 },
      errors_since_last_completed: 300,
    });
  });
});

describe.each(ways)("the oldest message in process, in a flow with %s", (_name, history) => {
  const waiting = (count: number, msAgo: number) =>
    each(count, msAgo, { status: "PROCESSING", ranMs: null }, "waiting");

  it("shows that messages hang in a flow without an error", async () => {
    const { item, text } = await health({ runs: [...history, ...each(3, HOUR), ...waiting(5, 20 * HOUR)] });
    expect(item).toMatchObject({ verdict: "healthy", messages: { failed: 0, processing: 5 } });
    const startedAt = iso(NOW - 20 * HOUR - 4000);
    const guid = `waiting${20 * HOUR}-4`;
    expect(item.oldest_processing).toEqual({ message_guid: guid, started_at: startedAt });
    expect(text["oldestProcessing"]).toEqual({ messageGuid: guid, startedAt });
  });

  it("is found among many", async () => {
    // The end that SAP's log may give one in process is no sign of its age.
    const old = ended(HOUR, { guid: "AGold", status: "PROCESSING", ranMs: 15 * HOUR });
    const { item } = await health({ runs: [...history, old, ...waiting(60, 2 * HOUR)] });
    expect(item).toMatchObject({
      messages: { processing: 61 },
      oldest_processing: { message_guid: "AGold", started_at: iso(NOW - 16 * HOUR) },
    });
    expect(oldestAsked()).toEqual(history.length > 0 ? [expect.stringContaining("$top=1&")] : []);
  });

  it("isn't asked for without one", async () => {
    const { item, text } = await health({ runs: [...history, ...each(3, HOUR), ...failed(1, HOUR)] });
    expect(item).not.toHaveProperty("oldest_processing");
    expect(text).not.toHaveProperty("oldestProcessing");
    expect(oldestAsked()).toEqual([]);
  });

  it("belongs to the window, like every number of the report", async () => {
    const log = { runs: [...history, ...each(3, HOUR), ...waiting(1, 30 * HOUR), ...waiting(1, HOUR)] };
    expect((await health(log)).item).toMatchObject({
      messages: { processing: 1 },
      oldest_processing: { started_at: iso(NOW - HOUR) },
    });
    expect((await health(log, { sinceHours: 48 })).item).toMatchObject({
      messages: { processing: 2 },
      oldest_processing: { started_at: iso(NOW - 30 * HOUR) },
    });
  });
});

it("the oldest message in process is left out if none is any more", async () => {
  const waiting = each(30, HOUR, { status: "PROCESSING", ranMs: null });
  const [first, later] = [[...HISTORY, ...waiting], HISTORY].map((all) => sapMessageLog({ runs: all }));
  h.recorder.respondWith((request) =>
    (request.url.searchParams.get("$orderby") === "LogStart" ? later! : first!)(request),
  );
  const { item } = await health(undefined);
  expect(item.messages["processing"]).toBe(30);
  expect(item).not.toHaveProperty("oldest_processing");
});
