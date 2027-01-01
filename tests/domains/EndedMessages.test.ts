/**
 * tests/domains/EndedMessages.test.ts
 *
 * sap_cpi_list_ended_messages (ADR 0026) for a program that keeps the headers of all messages: whatever SAP does with
 * messages of the same second, the pages together have each message once, and `covered` says up to where they are
 * complete. The simulated SAP sorts and cuts as SAP documents it, and as awkwardly as that allows.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { closed, problemsOf, STRICT_ENVELOPE } from "../support/structured-results.js";
import {
  ended,
  endOf,
  HOUR,
  NOW,
  sapError,
  sapMessageLog,
  type MessageLogOptions,
  type Run,
} from "../support/sap-message-log.js";

const TOOL = "sap_cpi_list_ended_messages";
const MINUTE = 60_000;
/** The start of a second well before the last five minutes. */
const T = NOW - HOUR;

const at = (ms: number) => new Date(ms).toISOString();
/** A message that ended then. */
const endedAt = (ms: number, run: Partial<Run> & Pick<Run, "guid">): Run => ended(NOW - ms, run);
/** So many messages that ended in the same second, spread over its milliseconds. */
const inSecond = (second: number, count: number, prefix = "m"): Run[] =>
  Array.from({ length: count }, (_, i) =>
    endedAt(second + ((i * 7) % 1000), { guid: `${prefix}${String(i).padStart(4, "0")}` }),
  );

interface Page {
  readonly summary: {
    readonly window: { readonly from: string; readonly to: string; readonly hours: number };
    readonly covered: { readonly from: string; readonly to: string };
  };
  readonly items: ReadonlyArray<{
    readonly message_guid: string;
    readonly ended_at: string;
    readonly error_read?: boolean;
    readonly custom_headers_read?: boolean;
    readonly fingerprint?: string;
    readonly untrusted: Record<string, unknown>;
  }>;
  readonly page: {
    readonly truncated: boolean;
    readonly returned: number;
    readonly next?: { readonly cursor: string };
  };
  readonly basis: { readonly notes?: readonly string[] };
}

let h: ConnectedHarness;
let schema: Record<string, unknown>;
let settings: string | undefined;

/** A server with these settings, and without a trace of the calls before. Kept until a test wants other settings. */
async function connect(env: Record<string, string> = {}) {
  if (settings !== JSON.stringify(env)) {
    if (settings !== undefined) await h.close();
    h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env });
    settings = JSON.stringify(env);
    freezeNondeterminism();
    const { tools } = await h.client.listTools();
    schema = closed(tools.find(({ name }) => name === TOOL)?.outputSchema ?? {});
  }
  h.recorder.calls.length = 0;
}

afterAll(() => h.close());

const tenant = (options: MessageLogOptions | StubResponder) =>
  h.recorder.respondWith(typeof options === "function" ? options : sapMessageLog(options));

async function call(args: Record<string, unknown> = {}) {
  const result = await h.client.callTool({ name: TOOL, arguments: args });
  return { result, body: textOf(result) };
}

/** A page, after a look at whether both forms say the same. */
async function read(args: Record<string, unknown> = {}): Promise<Page & { text: Record<string, unknown> }> {
  const { result, body } = await call(args);
  expect(result.isError, body).toBeFalsy();
  const page = JSON.parse(JSON.stringify(result.structuredContent)) as Page;
  expect(problemsOf(schema, page)).toBeUndefined();
  expect(problemsOf(STRICT_ENVELOPE, page)).toBeUndefined();
  const text = JSON.parse(body) as Record<string, unknown> & { messages: Array<{ messageGuid: string }> };
  expect(text.messages.map(({ messageGuid }) => messageGuid)).toEqual(page.items.map((item) => item.message_guid));
  expect(text["covered"]).toEqual(page.summary.covered);
  expect(text["nextCursor"]).toEqual(page.page.next?.cursor);
  expect(text["complete"]).toBe(page.page.next === undefined);
  expect(page.page.truncated).toBe(page.page.next !== undefined);
  return { ...page, text };
}

/** Every page of a list. `between` runs before each page but the first. */
async function readAll(args: Record<string, unknown>, between?: (page: Page) => void): Promise<Page[]> {
  const pages = [await read(args)];
  for (let next = pages[0]!.page.next; next; next = pages.at(-1)!.page.next) {
    if (pages.length > 200) throw new Error("The list doesn't end");
    between?.(pages.at(-1)!);
    const { sinceHours: _hours, from: _from, to: _to, ...rest } = args;
    pages.push(await read({ ...rest, ...next }));
  }
  return pages;
}

const guidsOf = (pages: readonly Page[]) => pages.flatMap(({ items }) => items.map((item) => item.message_guid));

/** What a complete list of these runs has, in its order. */
const expected = (runs: readonly Run[], from: number, to: number) =>
  runs
    .filter((run) => run.ranMs !== null && endOf(run) >= from && endOf(run) < to)
    .sort((a, b) => endOf(a) - endOf(b) || (a.guid < b.guid ? -1 : 1))
    .map(({ guid }) => guid);

/** The requests for lists of messages, without their encoding. */
const lists = () =>
  h.recorder.calls
    .map(({ url }) => decodeURIComponent(new URL(url).pathname + new URL(url).search).replaceAll("+", " "))
    .filter((url) => url.includes("/MessageProcessingLogs?"));

/** The queries of error texts, and those of custom header properties. */
const errorRequests = () => h.recorder.calls.filter(({ url }) => url.includes("/ErrorInformation/")).length;
const headerRequests = () =>
  h.recorder.calls.flatMap(({ url }) => {
    const [, guid] = /\('([^']+)'\)\/CustomHeaderProperties$/.exec(decodeURIComponent(url)) ?? [];
    return guid === undefined ? [] : [guid];
  });

/** Runs `act` and returns how many requests to SAP were open at the same time at most. */
async function mostAtOnce(act: () => Promise<unknown>): Promise<number> {
  let open = 0;
  let most = 0;
  const { fetch } = globalThis;
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    open++;
    most = Math.max(most, open);
    await new Promise((resolve) => setTimeout(resolve, 2));
    open--;
    return fetch(input, init);
  });
  await act();
  spy.mockRestore();
  return most;
}

// ---------------------------------------------------------------------------
// Nothing is missed
// ---------------------------------------------------------------------------

/** Up to 30 messages within eight seconds, so that many share a second, and some the millisecond. */
const messages = fc
  .array(fc.record({ second: fc.integer({ min: 0, max: 7 }), ms: fc.constantFrom(0, 1, 250, 999) }), {
    maxLength: 30,
    size: "max",
  })
  .map((list) => list.map(({ second, ms }, i) => endedAt(T + second * 1000 + ms, { guid: `m${i}` })));

const lists30 = fc.record({
  runs: messages,
  sortsWholeSeconds: fc.boolean(),
  // One second can hold 40 in these tests, and SAP is asked for five pages of one at most.
  pageSize: fc.integer({ min: 8, max: 12 }),
  top: fc.integer({ min: 1, max: 9 }),
  from: fc.integer({ min: -500, max: 3500 }).map((ms) => T + ms),
  to: fc.integer({ min: 4000, max: 9500 }).map((ms) => T + ms),
});

/** The spans of the pages follow each other, from the start of the list to its end. */
function expectSpansToJoin(pages: readonly Page[], from: number, to: number) {
  const spans = pages.map(({ summary }) => summary.covered);
  expect(spans[0]!.from).toBe(at(from));
  expect(spans.slice(1).map((span) => span.from)).toEqual(spans.slice(0, -1).map((span) => span.to));
  expect(spans.at(-1)!.to).toBe(at(to));
  for (const { summary } of pages) expect(summary.window).toMatchObject({ from: at(from), to: at(to) });
}

describe("every message of a time span", () => {
  beforeEach(() => connect());

  it("comes once and in order, however SAP sorts those of the same second", async () => {
    await fc.assert(
      fc.asyncProperty(lists30, async ({ from, to, top, ...log }) => {
        tenant({ ...log, ties: "changing" });
        const pages = await readAll({ from: at(from), to: at(to), top });
        expect(guidsOf(pages)).toEqual(expected(log.runs, from, to));
        for (const { items } of pages) expect(items.length).toBeLessThanOrEqual(top);
        expectSpansToJoin(pages, from, to);
      }),
      { numRuns: 60 },
    );
  }, 60_000);

  it("is in a run that starts where the span of any page ended", async () => {
    await fc.assert(
      fc.asyncProperty(lists30, fc.nat(), async ({ from, to, top, ...log }, stop) => {
        tenant({ ...log, ties: "changing" });
        const pages = await readAll({ from: at(from), to: at(to), top });
        // The program stops after one of the pages, and another run goes on from what that one covered.
        const kept = pages.slice(0, 1 + (stop % pages.length));
        const next = Date.parse(kept.at(-1)!.summary.covered.to);
        const second = next < to ? await readAll({ from: at(next), to: at(to), top }) : [];
        expect(new Set(guidsOf([...kept, ...second]))).toEqual(new Set(expected(log.runs, from, to)));
      }),
      { numRuns: 40 },
    );
  }, 60_000);

  it("comes even if others end again between two pages, and new ones arrive", async () => {
    await fc.assert(
      fc.asyncProperty(lists30, fc.array(fc.nat(29), { minLength: 1 }), async ({ from, to, top, ...log }, moving) => {
        let runs = log.runs;
        const moved = new Set<string>();
        tenant({ ...log, ties: "changing" });
        const pages = await readAll({ from: at(from), to: at(to), top }, () => {
          const guid = `m${moving[moved.size % moving.length]}`;
          moved.add(guid);
          // It ends again, half an hour later, and SAP logs another message that ended long before.
          runs = runs.map((run) => (run.guid === guid ? endedAt(T + HOUR / 2, { guid }) : run));
          if (runs.length < 40) runs = [...runs, endedAt(T + 4000, { guid: `late${runs.length}` })];
          tenant({ ...log, runs, ties: "changing" });
        });
        const stayed = (guid: string) => !moved.has(guid) && !guid.startsWith("late");
        expect(guidsOf(pages).filter(stayed)).toEqual(expected(log.runs, from, to).filter(stayed));
      }),
      { numRuns: 40 },
    );
  }, 60_000);
});

describe("a page", () => {
  beforeEach(() => connect());

  it("takes one request, and one more message than it returns", async () => {
    tenant({ runs: Array.from({ length: 5 }, (_, i) => endedAt(T + i * 1000, { guid: `m${i}` })) });
    const pages = await readAll({ from: at(T), to: at(T + 10_000), top: 2 });
    expect(pages.map(({ items }) => items.length)).toEqual([2, 2, 1]);
    const fields =
      "MessageGuid,CorrelationId,ApplicationMessageId,ApplicationMessageType,IntegrationFlowName,IntegrationArtifact,Status,CustomStatus,LogLevel,LogStart,LogEnd,Sender,Receiver,PredecessorMessageGuid";
    const from = (second: string) =>
      `/api/v1/MessageProcessingLogs?$filter=LogEnd ge datetime'2025-12-31T23:00:0${second}' and LogEnd lt datetime'2025-12-31T23:00:10'&$orderby=LogEnd&$select=${fields}&$top=3`;
    expect(lists()).toEqual([from("0"), from("2"), from("4")]);
  });

  it("ends with a whole second, so it can be shorter than asked for", async () => {
    tenant({ runs: [endedAt(T, { guid: "a" }), ...inSecond(T + 1000, 3), endedAt(T + 2000, { guid: "z" })] });
    const [first, second, ...more] = await readAll({ from: at(T), to: at(T + 5000), top: 3 });
    expect(guidsOf([first!])).toEqual(["a"]);
    expect(first!.summary.covered).toEqual({ from: at(T), to: at(T + 1000) });
    expect(guidsOf([second!])).toEqual(["m0000", "m0001", "m0002"]);
    expect(guidsOf(more)).toEqual(["z"]);
  });

  it("asks SAP for 1,000 messages at most", async () => {
    tenant({ runs: Array.from({ length: 1001 }, (_, i) => endedAt(T + i * 100, { guid: `m${i}` })) });
    const pages = await readAll({ from: at(T), to: at(T + HOUR / 2), top: 1000 });
    // The last of the 1,000 is in a second that goes on in the next page.
    expect(pages.map(({ items }) => items.length)).toEqual([990, 11]);
    expect(lists().map((url) => /\$top=(\d+)/.exec(url)?.[1])).toEqual(["1000", "1000"]);
  });

  it("ends the list without another request if SAP has no more", async () => {
    tenant({ runs: inSecond(T, 3) });
    const pages = await readAll({ from: at(T), to: at(T + 5000), top: 3 });
    expect(pages).toHaveLength(1);
    expect(pages[0]!.page).toEqual({ truncated: false, returned: 3 });
    expect(lists()).toHaveLength(1);
  });

  it("has a message without an end once it has ended, and again when it ended again", async () => {
    const args = { from: at(T), to: at(T + 60_000) };
    const running = { guid: "long", hoursAgo: 1, ranMs: null };
    tenant({ runs: [running, ...inSecond(T, 1)] });
    expect(guidsOf(await readAll(args))).toEqual(["m0000"]);
    tenant({ runs: [endedAt(T + 1000, { guid: "long", status: "RETRY" })] });
    const [first] = await readAll(args);
    expect(first!.items).toMatchObject([{ message_guid: "long", status: "RETRY", ended_at: at(T + 1000) }]);
    tenant({ runs: [endedAt(T + 9000, { guid: "long" })] });
    const [second] = await readAll({ ...args, from: first!.summary.covered.to, to: at(T + 90_000) });
    expect(second!.items).toEqual([]);
    const [again] = await readAll({ ...args, from: at(T + 2000) });
    expect(again!.items).toMatchObject([{ message_guid: "long", status: "COMPLETED", ended_at: at(T + 9000) }]);
  });
});

describe("a second with more messages than a page takes", () => {
  beforeEach(() => connect());

  it("goes over several pages, and is complete only with the last of them", async () => {
    const runs = [endedAt(T - 1000, { guid: "a" }), ...inSecond(T, 120), endedAt(T + 1000, { guid: "z" })];
    tenant({ runs, ties: "changing" });
    const args = { from: at(T - 5000), to: at(T + 5000), top: 50 };
    const pages = await readAll(args);
    expect(guidsOf(pages)).toEqual(expected(runs, T - 5000, T + 5000));
    expect(pages.map(({ items }) => items.length)).toEqual([1, 50, 50, 20, 1]);
    // A run that goes on from the end of a span gets the whole second again, and none of it is lost.
    expect(pages.map(({ summary }) => [summary.covered.from, summary.covered.to].map(Date.parse))).toEqual([
      [T - 5000, T],
      [T, T],
      [T, T],
      [T, T + 1000],
      [T + 1000, T + 5000],
    ]);
    const single = "LogEnd ge datetime'2025-12-31T23:00:00' and LogEnd lt datetime'2025-12-31T23:00:01'";
    // The second page sees that the second doesn't fit, and reads it alone. The next ones know it already.
    expect(lists().map((url) => url.includes(single))).toEqual([false, false, true, true, true, false]);
  });

  it("is read by the call that finds it, so no page is empty because of it", async () => {
    const runs = [...inSecond(T, 60), ...inSecond(T + 3000, 60, "n")];
    tenant({ runs });
    const pages = await readAll({ from: at(T - 5000), to: at(T + 9000), top: 50 });
    expect(guidsOf(pages)).toEqual(expected(runs, T - 5000, T + 9000));
    expect(pages.map(({ items }) => items.length)).toEqual([50, 10, 50, 10, 0]);
    expect(pages.map(({ summary }) => [summary.covered.from, summary.covered.to].map(Date.parse))).toEqual([
      [T - 5000, T],
      [T, T + 1000],
      [T + 1000, T + 3000],
      [T + 3000, T + 4000],
      [T + 4000, T + 9000],
    ]);
    // One that finds the second and one that reads it whole; the page after that needs only the latter.
    expect(lists()).toHaveLength(2 + 1 + 2 + 1 + 1);
  });

  it("is read with SAP's own link when it has more than 1,000", async () => {
    const runs = inSecond(T, 1500);
    tenant({ runs });
    const pages = await readAll({ from: at(T), to: at(T + 3000), top: 1000 });
    expect(guidsOf(pages)).toEqual(expected(runs, T, T + 3000));
    expect(pages.map(({ items }) => items.length)).toEqual([1000, 500, 0]);
    // One that shows that the second doesn't fit, two for each page of it, and one for what follows.
    expect(lists()).toHaveLength(1 + 2 + 2 + 1);
    // SAP says how many messages the second has, so none that it leaves out goes unnoticed.
    const counted = lists().map((url) => url.includes("$inlinecount=allpages"));
    expect(counted).toEqual([false, true, true, true, true, false]);
  });

  it("is refused when it has more than 5,000, and the error says how to go on", async () => {
    tenant({ runs: [...inSecond(T, 5001), endedAt(T + 1000, { guid: "z" })] });
    const { result, body } = await call({ from: at(T), to: at(T + 3000), top: 1000 });
    expect(result.isError).toBe(true);
    expect(body).toBe(
      "[PAYLOAD_TOO_LARGE] More than 5000 messages ended in the second from 2025-12-31T23:00:00.000Z, and this tool reads no more of one second. To go on without them, start again with from=2025-12-31T23:00:01.000Z",
    );
    const pages = await readAll({ from: "2025-12-31T23:00:01.000Z", to: at(T + 3000), top: 1000 });
    expect(guidsOf(pages)).toEqual(["z"]);
  });
});

describe("an answer of SAP that a complete list can't be made of", () => {
  beforeEach(() => connect());

  const entry = (guid: unknown, end: number | null, more: object = {}) => ({
    MessageGuid: guid,
    Status: "COMPLETED",
    LogStart: `/Date(${T})/`,
    LogEnd: end === null ? null : `/Date(${end})/`,
    ...more,
  });
  /** Answers each list with the next of these. */
  const answers = (...bodies: object[]) => {
    let next = 0;
    tenant(({ url }) => {
      if (!url.pathname.endsWith("/MessageProcessingLogs")) return Response.json({ d: { Active: false } });
      return Response.json({ d: bodies[Math.min(next++, bodies.length - 1)] });
    });
  };
  const args = { from: at(T), to: at(T + 60_000), top: 2 };

  it.each([
    [
      "is in another order",
      [{ results: [entry("a", T + 5000), entry("b", T + 1000), entry("c", T + 9000)] }],
      "SAP's list isn't in the order that was asked for, so a page of it could miss messages.",
    ],
    [
      "starts before the time that was asked for",
      [{ results: [entry("a", T - 5000), entry("b", T + 1000), entry("c", T + 9000)] }],
      "SAP's list isn't in the order that was asked for, so a page of it could miss messages.",
    ],
    [
      "has nothing but messages without an end",
      [{ results: [entry("a", null), entry("b", null), entry("c", null)] }],
      "SAP's list has only messages without an end, which weren't asked for.",
    ],
    ["has a message without a GUID", [{ results: [entry(null, T)] }], "SAP's list has a message without a GUID."],
    [
      "has fewer messages of a second than SAP counts",
      [
        { results: [entry("a", T), entry("b", T), entry("c", T)] },
        { results: [entry("a", T), entry("b", T), entry("c", T)], __count: "4" },
      ],
      "Of 4 messages that ended in the second from 2025-12-31T23:00:00.000Z, SAP listed 3. Send the call again. If that doesn't help, start again with from=2025-12-31T23:00:01.000Z",
    ],
    [
      "has a message of a second twice",
      [
        { results: [entry("a", T), entry("b", T), entry("c", T)] },
        { results: [entry("a", T), entry("b", T), entry("b", T)] },
      ],
      "Of 3 messages that ended in the second from 2025-12-31T23:00:00.000Z, SAP listed 2. Send the call again. If that doesn't help, start again with from=2025-12-31T23:00:01.000Z",
    ],
  ])("is refused: it %s", async (_name, bodies, message) => {
    answers(...bodies);
    const { result, body } = await call(args);
    expect(body).toBe(`[UPSTREAM_INVALID_RESPONSE] ${message}`);
    expect(result.structuredContent).toMatchObject({ error_code: "UPSTREAM_INVALID_RESPONSE", message });
  });

  it("isn't one with a message without an end, or in which SAP cut the page earlier", async () => {
    answers(
      { results: [entry("a", T), entry("x", null), entry("b", T + 1000)], __next: "https://x.test/?$skiptoken=2" },
      { results: [entry("b", T + 1000)] },
    );
    const pages = await readAll({ ...args, top: 9 });
    expect(guidsOf(pages)).toEqual(["a", "b"]);
    // It goes on by time, not with the link.
    expect(lists().filter((url) => url.includes("$skiptoken"))).toEqual([]);
  });

  it("isn't one with messages that ended after the span, which are left out", async () => {
    answers({ results: [entry("a", T), entry("b", T + 1000), entry("c", T + 2000)] });
    const page = await read({ ...args, to: at(T + 500) });
    expect(guidsOf([page])).toEqual(["a"]);
    expect(page.page.next).toBeUndefined();
  });

  it("isn't one whose messages have ended again before the second was read whole", async () => {
    answers({ results: [entry("a", T), entry("b", T), entry("c", T)] }, { results: [], __count: "0" });
    const page = await read(args);
    expect(page).toMatchObject({ items: [], page: { truncated: true }, summary: { covered: { to: at(T + 1000) } } });
    // SAP's log isn't empty.
    expect(page.basis.notes).toBeUndefined();
  });
});

describe("the time span", () => {
  beforeEach(async () => {
    await connect();
    tenant({ runs: [endedAt(NOW - 6 * MINUTE, { guid: "a" }), endedAt(NOW - 2 * MINUTE, { guid: "b" })] });
  });

  it("ends five minutes before now, and starts a day earlier", async () => {
    const page = await read();
    expect(page.summary).toEqual({
      window: { from: at(NOW - 5 * MINUTE - 24 * HOUR), to: at(NOW - 5 * MINUTE), hours: 24 },
      covered: { from: at(NOW - 5 * MINUTE - 24 * HOUR), to: at(NOW - 5 * MINUTE) },
    });
    expect(guidsOf([page])).toEqual(["a"]);
    expect(page.basis.notes).toBeUndefined();
  });

  it("can go back 30 days for a first load", async () => {
    const page = await read({ sinceHours: 720, top: 1000 });
    expect(page.summary.window).toMatchObject({ from: at(NOW - 5 * MINUTE - 720 * HOUR), hours: 720 });
    expect(page.basis.notes).toEqual([expect.stringContaining("SAP keeps monitoring data for 30 days by default")]);
  });

  it("goes up to a later time if one is given, with a note that messages can be missing", async () => {
    const note =
      "The list goes up to less than five minutes ago. SAP may log a message later than it ended, so some of them can be missing.";
    const page = await read({ sinceHours: 1, to: at(NOW - MINUTE) });
    expect(guidsOf([page])).toEqual(["a", "b"]);
    expect(page.basis.notes).toEqual([note]);
    const exactly = await read({ sinceHours: 1, to: at(NOW - 5 * MINUTE) });
    expect(exactly.basis.notes).toBeUndefined();
  });

  it("never ends after now, because the next run starts there", async () => {
    const page = await read({ sinceHours: 1, to: at(NOW + HOUR) });
    expect(page.summary.covered).toEqual({ from: at(NOW - HOUR), to: at(NOW) });
  });

  it("is exact to the millisecond, though SAP compares seconds", async () => {
    tenant({ runs: [0, 400, 500, 900].map((ms) => endedAt(T + ms, { guid: `at${ms}` })) });
    const page = await read({ from: at(T + 400), to: at(T + 900) });
    expect(guidsOf([page])).toEqual(["at400", "at500"]);
    expect(page.summary.covered).toEqual({ from: at(T + 400), to: at(T + 900) });
  });

  it("is empty for a run that comes so soon after another that nothing has settled since", async () => {
    const from = at(NOW - 3 * MINUTE);
    const page = await read({ from });
    expect(page).toMatchObject({ summary: { covered: { from, to: from } }, items: [], page: { truncated: false } });
    expect(page.basis.notes).toEqual([
      "There is nothing to read yet: without `to` the list ends five minutes before now, and `from` is later than that.",
    ]);
    expect(lists()).toEqual([]);
    // The end of the last run as the start of the next one, within the same second.
    const same = at(NOW - 5 * MINUTE);
    expect((await read({ from: same })).summary.covered).toEqual({ from: same, to: same });
  });

  it.each([
    ["from after to", { from: at(T + 1), to: at(T) }],
    ["from equal to to", { from: at(T), to: at(T) }],
    ["from in the future", { from: at(NOW + 1000) }],
    ["both in the future", { from: at(NOW + 1000), to: at(NOW + 2000) }],
  ])("is refused with %s", async (_name, args) => {
    const { body } = await call(args);
    expect(body).toBe("[INVALID_REQUEST] from must be earlier than to, and not in the future");
    expect(lists()).toEqual([]);
  });

  it("says what an empty log can mean, but only for the whole list", async () => {
    tenant({ runs: [endedAt(T, { guid: "a" }), endedAt(T + 1000, { guid: "b" })] });
    const [first, second] = await readAll({ from: at(T), to: at(T + 1500), top: 1 });
    expect(first!.basis.notes).toBeUndefined();
    expect(second!.basis.notes).toBeUndefined();
    tenant({ runs: inSecond(T, 3) });
    const last = (await readAll({ from: at(T), to: at(T + 5000), top: 2 })).at(-1)!;
    expect(last.items).toEqual([]);
    expect(last.basis.notes).toBeUndefined();
    tenant({ runs: [] });
    expect((await read()).basis.notes).toEqual([expect.stringMatching(/^SAP's log holds no message/)]);
  });
});

describe("the cursor", () => {
  const cursor = (parts: unknown) => Buffer.from(JSON.stringify(parts)).toString("base64url");
  const [from, to] = [T, T + 60_000];

  beforeEach(async () => {
    await connect();
    tenant({ runs: inSecond(T, 5) });
  });

  it("holds the time span, so other times don't matter with it", async () => {
    const [first] = await readAll({ from: at(T), to: at(T + 5000), top: 2 });
    const page = await read({ cursor: first!.page.next!.cursor, top: 2, from: at(T - HOUR), sinceHours: 1 });
    expect(page.summary.window).toEqual(first!.summary.window);
    expect(guidsOf([page])).toEqual(["m0002", "m0003"]);
  });

  it("is still good when the next page comes later", async () => {
    const [first] = await readAll({ from: at(T), top: 2 });
    const later = cursor([1, T, NOW + 4 * MINUTE, T]);
    // The clock of another instance can be a little ahead.
    expect((await read({ cursor: later })).summary.window.to).toBe(at(NOW + 4 * MINUTE));
    expect(first!.summary.window.to).toBe(at(NOW - 5 * MINUTE));
  });

  it.each([
    ["no cursor at all", "next-page"],
    ["no list", cursor({ from, to })],
    ["another version", cursor([2, from, to, from])],
    ["too few parts", cursor([1, from, to])],
    ["one part too many", cursor([1, from, to, from, from, "a", "b"])],
    ["a message without its GUID", cursor([1, from, to, from, from])],
    ["a GUID that is none", cursor([1, from, to, from, from, "a' or 1 eq 1"])],
    ["text for a time", cursor([1, String(from), to, from])],
    ["a time that can't be written", cursor([1, -1e15, to, from])],
    ["a place before the span", cursor([1, from, to, from - 1000])],
    ["a place after the span", cursor([1, from, to, to])],
    ["a place within a second", cursor([1, from, to, from + 1])],
    ["a message of another second", cursor([1, from, to, from, from + 1000, "a"])],
    ["a span that ends in the future", cursor([1, from, NOW + HOUR, from])],
  ])("is refused when it has %s", async (_name, wrong) => {
    const { result, body } = await call({ cursor: wrong });
    expect(body).toBe("[INVALID_REQUEST] cursor must be one that this tool returned. Start again without it");
    expect(result.isError).toBe(true);
    expect(lists()).toEqual([]);
  });
});

describe("what a message has", () => {
  const order = {
    guid: "AGtestmessage0000000000000001",
    status: "FAILED",
    customStatus: "Order rejected",
    flow: "acme_orders",
    correlationId: "AGcorrelation0000000000000001",
    predecessor: "AGtestmessage0000000000000000",
    orderNumber: "4711",
    messageType: "Orders",
    sender: "SHOP",
    // As the log has it for a message with two receivers.
    receiver: "ERP,CRM",
    headers: { OrderNo: "4711", orderno: "lower case", Region: "EMEA" },
    error: "HTTP call to https://acme.example.test/orders?key=acme4711 failed with 503 at 12:00:01",
  };

  it("is the same in both forms", async () => {
    await connect();
    tenant({ runs: [endedAt(T, { ...order, ranMs: 1500 })] });
    const page = await read({ from: at(T), to: at(T + 1000), headerNames: ["OrderNo", "Unknown"], errorTexts: 1 });
    const error = "HTTP call to https://acme.example.test/orders?… failed with 503 at 12:00:01";
    const fingerprint = expect.stringMatching(/^[0-9a-f]{12}$/);
    expect(page.items).toEqual([
      {
        message_guid: order.guid,
        status: "FAILED",
        started_at: at(T - 1500),
        ended_at: at(T),
        error_read: true,
        custom_headers_read: true,
        fingerprint,
        fingerprint_format: "error-fingerprint/v1",
        untrusted: {
          integration_flow_id: "acme_orders",
          custom_status: "Order rejected",
          application_message_id: "4711",
          application_message_type: "Orders",
          correlation_id: order.correlationId,
          predecessor_message_guid: order.predecessor,
          sender: "SHOP",
          receiver: "ERP,CRM",
          error,
          custom_headers: [{ name: "OrderNo", value: "4711" }],
        },
      },
    ]);
    expect(page.text).toEqual({
      window: page.summary.window,
      covered: page.summary.covered,
      messages: [
        {
          messageGuid: order.guid,
          integrationFlow: "acme_orders",
          status: "FAILED",
          customStatus: "Order rejected",
          start: at(T - 1500),
          end: at(T),
          applicationMessageId: "4711",
          applicationMessageType: "Orders",
          correlationId: order.correlationId,
          predecessorMessageGuid: order.predecessor,
          sender: "SHOP",
          receiver: "ERP,CRM",
          errorRead: true,
          error,
          fingerprint,
          fingerprintFormat: "error-fingerprint/v1",
          customHeadersRead: true,
          customHeaders: [{ name: "OrderNo", value: "4711" }],
        },
      ],
      complete: true,
      basis: { logLevels: ["INFO"], externalLogging: "inactive" },
    });
    // The same error has the same fingerprint in the other tools.
    const summary = await h.client.callTool({ name: "sap_cpi_summarize_failures", arguments: { sinceHours: 2 } });
    expect(textOf(summary)).toContain(page.items[0]!.fingerprint);
  });

  it("is without its custom status if that repeats the status, and without what SAP doesn't have", async () => {
    await connect();
    tenant({
      runs: [
        endedAt(T, {
          guid: "a",
          customStatus: "COMPLETED",
          sender: null,
          receiver: "",
          messageType: null,
          predecessor: null,
        }),
      ],
    });
    const page = await read({ from: at(T), to: at(T + 1000), headerNames: ["OrderNo"], errorTexts: 50 });
    expect(page.items).toEqual([
      {
        message_guid: "a",
        status: "COMPLETED",
        started_at: at(T - 1000),
        ended_at: at(T),
        custom_headers_read: true,
        untrusted: { integration_flow_id: "acme_orders" },
      },
    ]);
  });
});

describe("custom header properties", () => {
  const args = { from: at(T), to: at(T + 1000) };
  const run = endedAt(T, { guid: "a", headers: { OrderNo: "4711", ApiToken: "acme4711", Region: "EMEA" } });
  const headersIn = (page: Page) => page.items[0]!.untrusted["custom_headers"];
  const readOf = ({ items }: Page) => items.map((item) => item.custom_headers_read);
  /** A tenant that answers with this for the properties of a message. */
  const answering = (log: MessageLogOptions, answers: (guid: string) => Response | undefined) => {
    const others = sapMessageLog(log);
    tenant((request) => {
      const [, guid] = /\('([^']+)'\)\/CustomHeaderProperties$/.exec(decodeURIComponent(request.url.pathname)) ?? [];
      return (guid !== undefined && answers(guid)) || others(request);
    });
  };

  beforeEach(() => connect());

  it("are asked for message by message, because a tenant refuses them for a list, and each name once", async () => {
    tenant({ runs: [run, endedAt(T + 1, { guid: "b" }), endedAt(T + 2, { guid: "c", headers: { Region: "APJ" } })] });
    const page = await read({ ...args, headerNames: ["Region", "OrderNo", "Region"] });
    expect(page.items.map(({ untrusted }) => untrusted["custom_headers"])).toEqual([
      [
        { name: "Region", value: "EMEA" },
        { name: "OrderNo", value: "4711" },
      ],
      // It has none, and says that this is known.
      undefined,
      [{ name: "Region", value: "APJ" }],
    ]);
    expect(readOf(page)).toEqual([true, true, true]);
    expect(lists()).toHaveLength(1);
    expect(lists()[0]).toMatch(/Sender,Receiver,PredecessorMessageGuid&\$top=51$/);
    expect(headerRequests()).toEqual(["a", "b", "c"]);
  });

  it("aren't asked for if none is named", async () => {
    tenant({ runs: [run] });
    const page = await read(args);
    expect(headersIn(page)).toBeUndefined();
    expect(readOf(page)).toEqual([undefined]);
    expect(headerRequests()).toEqual([]);
  });

  it("can be there more than once, and hold something else than text", async () => {
    const values = ["1", "2", 3, { a: 4 }, null].map((value) => ({ Name: "No", Value: value }));
    answering({ runs: [run] }, () => Response.json({ d: { results: [null, ...values] } }));
    const page = await read({ ...args, headerNames: ["No"] });
    expect(headersIn(page)).toEqual(["1", "2", "3", '{"a":4}'].map((value) => ({ name: "No", value })));
  });

  it("are masked if their name is one of a credential, unless the operator has turned that off", async () => {
    tenant({ runs: [run] });
    const call = { ...args, headerNames: ["ApiToken", "OrderNo"] };
    const masked = await read(call);
    expect(headersIn(masked)).toEqual([
      { name: "ApiToken", value: "[REDACTED]" },
      { name: "OrderNo", value: "4711" },
    ]);
    expect(JSON.stringify(masked.text)).not.toContain("acme4711");
    await connect({ MCP_REDACT_SECRETS: "false" });
    tenant({ runs: [run] });
    expect(headersIn(await read(call))).toContainEqual({ name: "ApiToken", value: "acme4711" });
  });

  it("are masked by the same names as in the other tool that shows them", async () => {
    const secrets = [
      "Authorization",
      "Proxy-Authorization",
      "Ocp-Apim-Subscription-Key",
      "Token-Id",
      "private_key",
      "pwd_2",
    ];
    const others = ["order_number", "Token-Type", "SAP_Sender"];
    const properties = [...secrets, ...others].map((name) => ({ Name: name, Value: `value of ${name}` }));
    const shown = [
      ...secrets.map((name) => ({ name, value: "[REDACTED]" })),
      ...others.map((name) => ({ name, value: `value of ${name}` })),
    ];
    answering({ runs: [run] }, () => Response.json({ d: { results: properties } }));
    expect(headersIn(await read({ ...args, headerNames: [...secrets, ...others] }))).toEqual(shown);
    const detail = { messageGuid: run.guid, detail: "custom_headers" };
    const result = await h!.client.callTool({ name: "sap_cpi_get_message_processing_logs", arguments: detail });
    const rows = JSON.parse(textOf(result)) as Array<{ Name: string; Value: string }>;
    expect(rows.map(({ Name: name, Value: value }) => ({ name, value }))).toEqual(shown);
  });

  it("make a page of 100 messages at most, and the list still has every message once", async () => {
    // More than two pages of them within one second, and others around it.
    const runs = [
      ...Array.from({ length: 30 }, (_, i) => endedAt(T + i * 100, { guid: `before${i}` })),
      ...inSecond(T + 5000, 230),
      ...Array.from({ length: 130 }, (_, i) => endedAt(T + 7000 + i * 100, { guid: `after${i}` })),
    ].map((message) => ({ ...message, headers: { OrderNo: `of ${message.guid}` } }));
    tenant({ runs });
    const pages = await readAll({ from: at(T), to: at(T + 60_000), top: 1000, headerNames: ["OrderNo"] });
    expect(guidsOf(pages)).toEqual(expected(runs, T, T + 60_000));
    expect(Math.max(...pages.map(({ items }) => items.length))).toBe(100);
    for (const { message_guid: guid, untrusted } of pages.flatMap(({ items }) => items)) {
      expect(untrusted["custom_headers"]).toEqual([{ name: "OrderNo", value: `of ${guid}` }]);
    }
    // No message is asked for that isn't on the page.
    expect(headerRequests()).toHaveLength(runs.length);
    // Without them, a page takes them all.
    expect(guidsOf([await read({ from: at(T), to: at(T + 60_000), top: 1000 })])).toHaveLength(runs.length);
  });

  it("are read five at a time", async () => {
    tenant({ runs: inSecond(T, 12) });
    // Among them is the state of External Logging, which is asked for together with the list.
    expect(await mostAtOnce(() => read({ ...args, headerNames: ["OrderNo"] }))).toBe(5);
    expect(headerRequests()).toHaveLength(12);
  });

  it("are marked as not read if SAP can't give them, for example because the log has just been deleted", async () => {
    const runs = [run, endedAt(T + 1, { guid: "b" }), endedAt(T + 2, { guid: "c", headers: { OrderNo: "4713" } })];
    answering({ runs }, (guid) => (guid === "b" ? sapError(404) : undefined));
    const page = await read({ ...args, headerNames: ["OrderNo"] });
    expect(guidsOf([page])).toEqual(["a", "b", "c"]);
    expect(readOf(page)).toEqual([true, false, true]);
    expect(page.basis.notes).toEqual([
      "SAP didn't give the custom header properties of 1 message (UPSTREAM_NOT_FOUND). They are marked as not read.",
    ]);
    answering({ runs }, (guid) => (guid === "a" ? undefined : sapError(guid === "b" ? 500 : 404)));
    expect((await read({ ...args, headerNames: ["OrderNo"] })).basis.notes).toEqual([
      "SAP didn't give the custom header properties of 2 messages (UPSTREAM_ERROR, UPSTREAM_NOT_FOUND). They are marked as not read.",
    ]);
  });

  it("fail the call if the reason can pass, because the same call can be sent again", async () => {
    answering({ runs: [run] }, () => sapError(503));
    const { result } = await call({ ...args, headerNames: ["OrderNo"] });
    expect(result.structuredContent).toMatchObject({ error_code: "UPSTREAM_UNAVAILABLE", retryable: true });
  });
});

describe("error texts", () => {
  const args = { from: at(T), to: at(T + 60_000) };
  const statuses = ["COMPLETED", "FAILED", "RETRY", "ESCALATED", "CANCELLED", "FAILED"];
  const runs = statuses.map((status, i) =>
    endedAt(T + i * 1000, { guid: `m${i}`, status, error: status === "RETRY" ? undefined : `Broken: ${status}` }),
  );
  const readOf = ({ items }: Page) => items.map((item) => item.error_read);

  beforeEach(() => connect());

  it("are read for the first messages with an error, and the others are marked", async () => {
    tenant({ runs });
    const page = await read({ ...args, errorTexts: 3 });
    expect(readOf(page)).toEqual([undefined, true, true, true, undefined, false]);
    expect(page.items.map(({ untrusted }) => untrusted["error"])).toEqual([
      undefined,
      "Broken: FAILED",
      // SAP has no text for it.
      undefined,
      "Broken: ESCALATED",
      undefined,
      undefined,
    ]);
    expect(errorRequests()).toBe(3);
  });

  it("aren't read unless they are asked for", async () => {
    tenant({ runs });
    expect(readOf(await read(args))).toEqual([undefined, false, false, false, undefined, false]);
    expect(errorRequests()).toBe(0);
  });

  it("are only read for messages of the page", async () => {
    tenant({ runs });
    expect(readOf(await read({ ...args, errorTexts: 50, top: 2 }))).toEqual([undefined, true]);
    expect(errorRequests()).toBe(1);
  });

  /** Refuses the text of these messages. */
  const refusing = (guids: readonly string[], status: number) => {
    const log = sapMessageLog({ runs });
    tenant((request) => {
      const refused = guids.some((guid) => request.url.pathname.includes(`('${guid}')/ErrorInformation`));
      return refused ? sapError(status) : log(request);
    });
  };

  it("don't take the list with them if SAP refuses one", async () => {
    refusing(["m1"], 403);
    const page = await read({ ...args, errorTexts: 50 });
    expect(readOf(page)).toEqual([undefined, false, true, true, undefined, true]);
    expect(page.basis.notes).toEqual([
      "SAP didn't give the error text of 1 message (UPSTREAM_FORBIDDEN). They are marked as not read.",
    ]);
    refusing(["m1", "m3"], 500);
    expect((await read({ ...args, errorTexts: 50 })).basis.notes).toEqual([
      "SAP didn't give the error text of 2 messages (UPSTREAM_ERROR). They are marked as not read.",
    ]);
  });

  it("fail the call if the reason can pass, because the same call can be sent again", async () => {
    refusing(["m1"], 503);
    const { result } = await call({ ...args, errorTexts: 50 });
    expect(result.structuredContent).toMatchObject({ error_code: "UPSTREAM_UNAVAILABLE", retryable: true });
  });

  it("are read five at a time", async () => {
    const failed = Array.from({ length: 12 }, (_, i) => endedAt(T + i * 1000, { guid: `m${i}`, status: "FAILED" }));
    tenant({ runs: failed });
    const most = await mostAtOnce(async () => {
      expect(readOf(await read({ ...args, errorTexts: 50 }))).toEqual(failed.map(() => true));
    });
    expect(errorRequests()).toBe(12);
    expect(most).toBe(5);
  });
});

describe("a result that is too long for MCP_MAX_RESULT_BYTES", () => {
  const LIMIT = 8192;
  const env = { MCP_MAX_RESULT_BYTES: String(LIMIT) };
  const NO_ROOM =
    "More messages were read than MCP_MAX_RESULT_BYTES leaves room for. The next page reads them again, which a smaller `top` avoids.";

  it("becomes a shorter page, and not one with messages cut off", async () => {
    await connect(env);
    const longer = (runs: Run[]) => runs.map((run, i) => ({ ...run, orderNumber: "n".repeat(((i * 131) % 9) * 150) }));
    const long = fc.record({
      runs: messages.map(longer),
      pageSize: fc.constant(100),
      top: fc.integer({ min: 5, max: 40 }),
    });
    // Chance alone can draw short logs only. Each of these has at least one page that is too long.
    const tooLong = Array.from({ length: 12 }, (_, i) => ({
      runs: longer(inSecond(T + (i % 8) * 1000, 30)),
      pageSize: 100,
      top: 15 + i,
    }));
    let shortened = 0;
    await fc.assert(
      fc.asyncProperty(long, async ({ top, ...log }) => {
        tenant({ ...log, ties: "changing" });
        const pages = await readAll({ from: at(T), to: at(T + 9000), top });
        expect(guidsOf(pages)).toEqual(expected(log.runs, T, T + 9000));
        expectSpansToJoin(pages, T, T + 9000);
        for (const { items, basis } of pages) {
          if (basis.notes?.includes(NO_ROOM)) shortened++;
          expect(items.length).toBeLessThanOrEqual(top);
        }
      }),
      { numRuns: tooLong.length + 40, examples: tooLong.map((log) => [log]) },
    );
    expect(shortened).toBeGreaterThan(10);
  }, 60_000);

  it("keeps both forms below the limit, and says so", async () => {
    await connect(env);
    const levelOf = (i: number) => (i === 59 ? "DEBUG" : "INFO");
    const runs = Array.from({ length: 60 }, (_, i) => endedAt(T + i * 1000, { guid: `m${i}`, level: levelOf(i) }));
    tenant({ runs });
    const { result, body } = await call({ from: at(T), to: at(T + HOUR / 2), top: 60 });
    const page = result.structuredContent as Page;
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(LIMIT);
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(LIMIT);
    // As many as fit: another one would be too much.
    expect(Buffer.byteLength(body)).toBeGreaterThan(LIMIT - 600);
    // What it says about itself is about the messages that it has.
    expect(page.basis).toMatchObject({ notes: [NO_ROOM], log_levels: ["INFO"] });
    expect(page.page).toMatchObject({ truncated: true, returned: page.items.length });
    const all = await readAll({ from: at(T), to: at(T + HOUR / 2), top: 60 });
    expect(guidsOf(all)).toHaveLength(60);
    expect(all.at(-1)!.basis.notes).toBeUndefined();
  });

  it("shortens the texts of a message that is too long by itself, and loses neither it nor the cursor", async () => {
    await connect(env);
    const names = Array.from({ length: 20 }, (_, i) => `Header${i}`.padEnd(200, "x"));
    const text = 'ä\\"'.repeat(3000);
    const run = {
      guid: "AGtestmessage0000000000000001",
      status: "FAILED",
      customStatus: text,
      flow: text,
      correlationId: text,
      orderNumber: text,
      headers: Object.fromEntries(names.map((name) => [name, text])),
      error: text,
    };
    tenant({ runs: [endedAt(T, run), endedAt(T, { guid: "b" })], externalLogging: true });
    const { result, body } = await call({ from: at(T), to: at(NOW), top: 1, headerNames: names, errorTexts: 1 });
    const page = result.structuredContent as Page;
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(LIMIT);
    expect(problemsOf(schema, page)).toBeUndefined();
    expect(page.items).toMatchObject([{ message_guid: run.guid, status: "FAILED", ended_at: at(T), error_read: true }]);
    expect(page.page).toEqual({ truncated: true, returned: 1, next: { cursor: expect.any(String) } });
    const [json = "", note] = body.split("\n\n[Note: ");
    expect(note).toMatch(/^Result truncated at 8192 bytes/);
    const shown = JSON.parse(json) as { nextCursor: string; messages: object[] };
    expect(shown.nextCursor).toBe(page.page.next!.cursor);
    expect(shown.messages).toMatchObject([{ messageGuid: run.guid, status: "FAILED", end: at(T), errorRead: true }]);
    const next = await read({ cursor: shown.nextCursor, top: 1 });
    expect(guidsOf([next])).toEqual(["b"]);
  });

  it("needs room for one message, whatever its texts are", async () => {
    await connect({ MCP_MAX_RESULT_BYTES: String(LIMIT - 1) });
    tenant({ runs: inSecond(T, 1) });
    const { body } = await call();
    expect(body).toBe(
      "[PAYLOAD_TOO_LARGE] This tool needs MCP_MAX_RESULT_BYTES of at least 8192, because no message may get lost where a result is shortened.",
    );
    expect(h.recorder.calls).toEqual([]);
  });

  it("can be text alone, which has the cursor as well", async () => {
    await connect({ ...env, MCP_STRUCTURED_RESULTS: "off" });
    tenant({ runs: inSecond(T, 60) });
    const { result, body } = await call({ from: at(T), to: at(T + 1000), top: 60 });
    expect(result.structuredContent).toBeUndefined();
    const page = JSON.parse(body) as { messages: object[]; nextCursor: string; complete: boolean };
    expect(page.complete).toBe(false);
    const next = JSON.parse((await call({ cursor: page.nextCursor, top: 60 })).body) as typeof page;
    expect(page.messages.length).toBeGreaterThan(10);
    expect(page.messages.length + next.messages.length).toBeLessThanOrEqual(60);
  });
});
