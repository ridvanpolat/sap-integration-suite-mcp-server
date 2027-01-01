/**
 * tests/domains/SapRequests.test.ts
 *
 * How many requests one call of the monitoring tools sends to SAP. Whoever sets the request rate of a
 * deployment goes by the numbers in docs/tools.md, so they are counted here and compared with it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { NOW, runs, sapMessageLog, type MessageLogOptions, type Run } from "../support/sap-message-log.js";
import { documentedRequests, TOOL_REFERENCE } from "../support/tool-reference.js";

const LOGGING = "In addition, if no call has read the state of External Logging in the last ten minutes";

let h: ConnectedHarness;

/** Requests of one call, on a server that knows the state of External Logging already. */
async function requestsOf(name: string, args: Record<string, unknown>, log: MessageLogOptions): Promise<number> {
  h.recorder.respondWith(sapMessageLog(log));
  const { calls } = h.recorder;
  const before = calls.length;
  const { isError } = await h.client.callTool({ name, arguments: args });
  expect(isError ?? false).toBe(false);
  return calls.slice(before).filter(({ kind }) => kind === "api").length;
}

beforeEach(async () => {
  h = await connectHarness(CHARACTERIZATION_ENV);
  freezeNondeterminism();
  await requestsOf("sap_cpi_find_messages_by_business_key", { key: "4711" }, {});
});
/** The APIs in docs/sap-api-policy.md for a deployment that only watches messages. */
const TWO_APIS =
  /^\/api\/v1\/(MessageProcessingLogs|MessageProcessingLogCustomHeaderProperties|ExternalLoggingActivationStatus|IntegrationRuntimeArtifacts)\b/;

afterEach(async () => {
  for (const { kind, url } of h.recorder.calls) {
    if (kind === "api") expect(new URL(url).pathname).toMatch(TWO_APIS);
  }
  await h.close();
});

const withError = (hoursAgo: number): Run[] =>
  ["FAILED", "ESCALATED", "RETRY"].flatMap((status) => runs(1, { status, hoursAgo, error: `${status}: Refused` }));
const FEW = runs(197);
/** Those in process fill their list, whose number needs no proof: the first list has given one. */
const MANY = [...runs(249, { hoursAgo: 2 }), ...runs(20, { status: "PROCESSING", hoursAgo: 2 })];

/** The same messages with everything that a `messageFilter` can ask for, among as many of another interface. */
const sharing = (log: readonly Run[]): MessageLogOptions => {
  const values = (name: string) => ({ sender: name, receiver: name, messageType: name });
  return {
    runs: [
      ...log.map((run) => ({ ...run, ...values("ONE"), headers: { ...run.headers, interface: "ONE" } })),
      ...log.map((run) => ({
        ...run,
        ...values("TWO"),
        headers: { ...run.headers, interface: "TWO" },
        guid: `${run.guid}-2`,
      })),
    ],
  };
};
const BY_PROPERTIES = { messageFilter: { sender: "ONE", receiver: "ONE", applicationMessageType: "ONE" } };
const BY_HEADER = { messageFilter: { customHeader: { name: "interface", value: "ONE" } } };

describe("sap_cpi_get_process_health", () => {
  const TOOL = "sap_cpi_get_process_health";
  const ALL: ReadonlyArray<[string, number, MessageLogOptions]> = [
    ["A flow with at most 200 messages in the window, none with an error", 4, { runs: runs(200) }],
    ["A flow with at most 200 messages in the window, some with an error", 5, { runs: [...FEW, ...withError(1)] }],
    ["A flow with more messages, none with an error", 9, { runs: MANY }],
    [
      "A flow with more messages, the newest error among the latest 200",
      10,
      { runs: [...MANY, ...withError(1), ...runs(5, { hoursAgo: 0.5 }, "later")] },
    ],
    ["A flow with more messages, the newest error before the latest 200", 11, { runs: [...MANY, ...withError(20)] }],
  ];
  const OTHERS =
    "In addition, if one with more than 200 messages has cancelled, discarded or abandoned ones, or new ones may have arrived during the call";
  const MORE: ReadonlyArray<[string, number, MessageLogOptions]> = [
    ["In addition, if the flow is deployed and not started", 1, { runs: MANY, deployment: "ERROR" }],
    [OTHERS, 3, { runs: [...MANY, ...runs(2, { status: "DISCARDED" })] }],
    [OTHERS, 3, { runs: MANY, arriving: runs(1, { hoursAgo: 0 }, "new") }],
    [
      "In addition, if one with more than 200 messages has more than 20 in process",
      1,
      { runs: [...MANY, ...runs(1, { status: "PROCESSING", hoursAgo: 5 }, "waiting")] },
    ],
  ];
  const OUTAGE =
    "In addition, if the messages read so far don't reach back to the last success, for each of FAILED, ESCALATED and RETRY with more than 100 messages";
  const NO_END =
    "In addition, if SAP's log has no end for some messages, for each of FAILED, ESCALATED and RETRY with more than 100 of them, and for COMPLETED with more than 20";
  /** So many messages of each of these statuses, all after the last success. */
  const outage = (count: number, ...statuses: string[]): MessageLogOptions => ({
    runs: [...MANY, ...statuses.flatMap((status) => runs(count, { status, error: "Refused" }))],
  });
  const count = (log: MessageLogOptions) => requestsOf(TOOL, { integrationFlowId: "acme_orders" }, log);

  it.each(ALL)("%s: %i", async (call, requests, log) => {
    expect(await count(log)).toBe(requests);
    expect(documentedRequests(TOOL)[call]).toBe(String(requests));
  });

  it.each(MORE)("%s: %i", async (call, requests, log) => {
    expect((await count(log)) - (await count({ runs: MANY }))).toBe(requests);
    expect(documentedRequests(TOOL)[call]).toBe(String(requests));
  });

  it(`${OUTAGE}: 1`, async () => {
    // The newest error is among the latest 200. With the last success among them as well, the lists say it all.
    expect(await count(outage(190, "FAILED"))).toBe(10);
    expect(await count(outage(250, "FAILED"))).toBe(10 + 1);
    expect(await count(outage(100, "FAILED", "ESCALATED", "RETRY"))).toBe(10);
    expect(await count(outage(101, "FAILED", "ESCALATED", "RETRY"))).toBe(10 + 3);
    // Fewer than 200 since the last success, but SAP's first list is full of others.
    const open = runs(150, { status: "FAILED", ranMs: null, hoursAgo: 5, error: "Refused" });
    const log = [
      ...outage(101, "ESCALATED").runs!,
      ...open.slice(0, 100),
      ...runs(101, { status: "RETRY", hoursAgo: 5 }),
    ];
    expect(await count({ runs: log })).toBe(10 + 1);
    expect(documentedRequests(TOOL)[OUTAGE]).toBe("1");
  });

  it(`${NO_END}: 1 or 2`, async () => {
    for (const status of ["FAILED", "ESCALATED", "RETRY"]) {
      const open = (count: number, hoursAgo: number) => ({
        runs: [...MANY, ...runs(count, { status, ranMs: null, hoursAgo })],
      });
      expect(await count(open(100, 5))).toBe(11);
      expect(await count(open(101, 5))).toBe(11 + 1);
      // After the last success: how many?
      expect(await count(open(100, 1))).toBe(10);
      expect(await count(open(101, 1))).toBe(10 + 2);
      // The one list of a flow with few messages has them all.
      expect(await count({ runs: [...runs(20, { hoursAgo: 2 }), ...runs(150, { status, ranMs: null })] })).toBe(5);
    }
    const completed = (count: number) => [
      ...runs(count, { ranMs: null, hoursAgo: 8 }, "open"),
      ...runs(200, { hoursAgo: 6 }),
    ];
    for (const [hoursAgo, usual] of [
      [1, 10],
      [7, 11],
    ] as const) {
      const failure = runs(1, { status: "FAILED", error: "Refused", hoursAgo });
      const waiting = runs(1, { status: "PROCESSING", hoursAgo: 9 });
      expect(await count({ runs: [...completed(19), ...failure, ...waiting] })).toBe(usual);
      expect(await count({ runs: [...completed(20), ...failure, ...waiting] })).toBeGreaterThan(usual);
      expect(await count({ runs: [...completed(20), ...failure, ...waiting] })).toBeLessThanOrEqual(usual + 2);
    }
    expect(documentedRequests(TOOL)[NO_END]).toBe("1 or 2");
  });

  const OLDER = "In addition, for each of RETRY and PROCESSING with exactly 20 messages from before the window";
  it(`${OLDER}: 1`, async () => {
    const usual = await count({ runs: MANY });
    const older = (count: number, status: string) => runs(count, { status, hoursAgo: 90 }, `older${status}`);
    for (const [retry, processing, more] of [
      [19, 19, 0],
      [20, 300, 1],
      [21, 20, 1],
      [20, 20, 2],
    ] as const) {
      const log = [...MANY, ...older(retry, "RETRY"), ...older(processing, "PROCESSING")];
      expect(await count({ runs: log })).toBe(usual + more);
    }
    expect(documentedRequests(TOOL)[OLDER]).toBe("1");
  });

  const HEADER = "In addition, with `customHeader` in `messageFilter`, if any message fits";
  it(`${HEADER}: 1, and nothing for the other filters`, async () => {
    const down = outage(150, "FAILED", "RETRY").runs!;
    for (const log of [...[...ALL, ...MORE].map(([, , { runs = [] }]) => runs), down]) {
      const usual = await count({ runs: log });
      const args = { integrationFlowId: "acme_orders" };
      expect(await requestsOf(TOOL, { ...args, ...BY_PROPERTIES }, sharing(log))).toBe(usual);
      expect(await requestsOf(TOOL, { ...args, ...BY_HEADER }, sharing(log))).toBe(usual + 1);
    }
    expect(await requestsOf(TOOL, { integrationFlowId: "acme_orders", ...BY_HEADER }, { runs: MANY })).toBe(4);
    // Older messages alone are a reason to ask as well.
    const older = sharing(runs(2, { status: "RETRY", hoursAgo: 90 }));
    expect(await requestsOf(TOOL, { integrationFlowId: "acme_orders", ...BY_HEADER }, older)).toBe(4 + 1);
    expect(documentedRequests(TOOL)[HEADER]).toBe("1");
  });

  it("docs/tools.md names no other number", () => {
    const calls = new Set([...ALL, ...MORE].map(([call]) => call));
    expect(Object.keys(documentedRequests(TOOL))).toEqual([...calls, OUTAGE, NO_END, OLDER, HEADER, LOGGING]);
  });

  it.each([
    ["have no number", null],
    ["count their own entries only", String],
  ])("up to fifteen more come on top if SAP's lists %s", async (_, inlineCount) => {
    expect(TOOL_REFERENCE.replace(/\s+/g, " ")).toContain(
      "up to fifteen requests on a tenant whose lists don't say how many messages match",
    );
    const rest = [
      ...runs(2, { status: "DISCARDED" }),
      ...runs(1, { status: "PROCESSING", hoursAgo: 5 }, "waiting"),
      ...["RETRY", "PROCESSING"].flatMap((status) => runs(30, { status, hoursAgo: 90 }, `older${status}`)),
    ];
    const quiet = { runs: [...MANY, ...withError(20), ...rest], deployment: "ERROR" };
    const failures = (ranMs?: null) =>
      ["FAILED", "ESCALATED", "RETRY"].flatMap((status) => runs(150, { status, error: "Refused", ranMs }));
    const down = { runs: [...MANY, ...failures(), ...rest], deployment: "ERROR" };
    const open = { runs: [...MANY, ...failures(null), ...rest], deployment: "ERROR" };
    const allOpen = { ...open, runs: open.runs.map((run) => (run.status ? run : { ...run, ranMs: null })) };
    for (const [log, usual] of [
      [quiet, 11 + 1 + 3 + 1],
      [down, 10 + 1 + 3 + 1 + 3],
      [open, 10 + 1 + 3 + 1 + 3 + 3],
      [allOpen, 10 + 1 + 3 + 1 + 3 + 3 + 2],
    ] as const) {
      expect(await count(log)).toBe(usual);
      const more = await count({ ...log, inlineCount });
      expect(more).toBeGreaterThan(usual);
      expect(more).toBeLessThanOrEqual(usual + 15);
    }
  });
});

describe("sap_cpi_summarize_failures", () => {
  const TOOL = "sap_cpi_summarize_failures";
  const ONE = { integrationFlowId: "acme_orders" };

  it("sends the requests that docs/tools.md gives", async () => {
    expect(documentedRequests(TOOL)).toEqual({
      "One integration flow with at most 200 messages in the window": "2",
      "One with more messages, or all integration flows": "5",
      "All integration flows with a `messageFilter`": "as for one flow",
      "In addition, with exactly 20 messages in RETRY from before the window": "1",
      "In addition, with any message in RETRY from before the window, unless `errorSamples` is 0": "1",
      "In addition, with `customHeader` in `messageFilter`, if any message fits": "1",
      "In addition, for all integration flows, for each status with exactly `maxMessages` messages": "1",
      "In addition, for each integration flow whose error texts are read, up to `errorSamples` (5 by default)":
        "1 to 3",
      [LOGGING]: "1",
    });
    expect(await requestsOf(TOOL, ONE, { runs: runs(200) })).toBe(2);
    expect(await requestsOf(TOOL, ONE, { runs: MANY })).toBe(5);
    expect(await requestsOf(TOOL, {}, { runs: FEW })).toBe(5);
    // However many of them are read.
    const failed = runs(900, { status: "FAILED" });
    expect(await requestsOf(TOOL, { maxMessages: 1000, errorSamples: 0 }, { runs: failed })).toBe(5);
    // A full list whose number is no larger doesn't show that this number covers all.
    for (const statuses of [["FAILED"], ["FAILED", "ESCALATED", "RETRY"]]) {
      const log = { runs: [...FEW, ...statuses.flatMap((status) => runs(5, { status }))] };
      expect(await requestsOf(TOOL, { maxMessages: 5, errorSamples: 0 }, log)).toBe(5 + statuses.length);
    }
    for (const [older, forNumber, forError] of [
      [0, 0, 0],
      [1, 0, 1],
      [19, 0, 1],
      [20, 1, 1],
      [21, 0, 1],
    ] as const) {
      const log = { runs: [...FEW, ...runs(older, { status: "RETRY", hoursAgo: 90 }, "older")] };
      for (const [args, usual] of [
        [{}, 5],
        [ONE, 2],
      ] as const) {
        expect(await requestsOf(TOOL, args, log)).toBe(usual + forNumber + forError);
        expect(await requestsOf(TOOL, { ...args, errorSamples: 0 }, log)).toBe(usual + forNumber);
      }
    }
  });

  it("asks for the messages of an interface as for those of a flow, and once more by a custom header", async () => {
    for (const args of [{}, ONE]) {
      for (const [log, requests] of [
        [runs(200), 2],
        [MANY, 5],
        [[...FEW, ...runs(5, { status: "FAILED" })], 5],
      ] as const) {
        const own = { ...args, maxMessages: 5, errorSamples: 0 };
        expect(await requestsOf(TOOL, { ...own, ...BY_PROPERTIES }, sharing(log))).toBe(requests);
        expect(await requestsOf(TOOL, { ...own, ...BY_HEADER }, sharing(log))).toBe(requests + 1);
      }
      expect(await requestsOf(TOOL, { ...args, ...BY_HEADER }, { runs: MANY })).toBe(2);
      // Older messages alone are a reason to ask as well. The last is for the error of the oldest.
      const older = sharing(runs(2, { status: "RETRY", hoursAgo: 90 }));
      expect(await requestsOf(TOOL, { ...args, ...BY_HEADER }, older)).toBe(2 + 1 + 1);
    }
  });

  it("reads one to three error texts for each integration flow", async () => {
    const failed = (count: number, flow = "acme_orders") =>
      runs(count, { status: "FAILED", error: "Refused", flow }, flow);
    for (const [messages, texts] of [
      [1, 1],
      [2, 2],
      [3, 3],
      [60, 3],
    ] as const) {
      expect(await requestsOf(TOOL, ONE, { runs: [...FEW.slice(60), ...failed(messages)] })).toBe(2 + texts);
    }
    const flows = Array.from({ length: 7 }, (_, n) => failed(4, `acme_${n}`));
    // The five most affected flows, unless the caller asks for others.
    expect(await requestsOf(TOOL, {}, { runs: flows.flat() })).toBe(5 + 5 * 3);
  });
});

describe("sap_cpi_find_messages_by_business_key", () => {
  const TOOL = "sap_cpi_find_messages_by_business_key";
  const BY_ID = "In addition, with `customHeader` in `messageFilter`, for a search by an ID that finds any message";
  const BY_KEY =
    "In addition, with `customHeader` in `messageFilter`, for a search by a custom header property, for each message that has the key (up to 50)";

  const RELATED =
    "In addition, with `includeRelated` and `customHeader` in `messageFilter`, for each related message that fits the rest of it (up to 50)";

  it("sends the requests that docs/tools.md gives", async () => {
    expect(documentedRequests(TOOL)).toEqual({
      "By an ID": "1",
      "By a custom header property, depending on the number of hits": "1 to 5",
      "In addition, for a search by an ID that finds exactly `top` messages": "1",
      [BY_ID]: "1",
      [BY_KEY]: "1",
      "In addition, with `includeRelated`, for each correlation ID of the messages found (up to 10)": "1",
      [RELATED]: "1",
      "In addition, with `includeRelated`, for each message with an error (up to 20)": "1",
      [LOGGING]: "1",
    });
    const orders = (count: number): Run[] => runs(count, { orderNumber: "4711", headers: { order: "4711" } });
    for (const [matches, requests] of [
      [3, 1],
      [30, 1],
      [10, 2],
    ] as const) {
      expect(await requestsOf(TOOL, { key: "4711", top: 10 }, { runs: orders(matches) })).toBe(requests);
    }
    const byHeader = { key: "4711", searchIn: "custom_header", headerName: "order" };
    expect(await requestsOf(TOOL, byHeader, { runs: orders(30) })).toBe(1);
    expect(await requestsOf(TOOL, byHeader, { runs: orders(700) })).toBe(5);

    for (const [matches, requests] of [
      [0, 1],
      [3, 1],
      [30, 1],
      [10, 2],
    ] as const) {
      const byId = { key: "4711", top: 10 };
      expect(await requestsOf(TOOL, { ...byId, ...BY_PROPERTIES }, sharing(orders(matches)))).toBe(requests);
      const more = matches > 0 ? 1 : 0;
      expect(await requestsOf(TOOL, { ...byId, ...BY_HEADER }, sharing(orders(matches)))).toBe(requests + more);
    }
    expect(await requestsOf(TOOL, { ...byHeader, ...BY_PROPERTIES }, sharing(orders(15)))).toBe(1);
    expect(await requestsOf(TOOL, { ...byHeader, ...BY_HEADER }, sharing(orders(15)))).toBe(1 + 30);
    expect(await requestsOf(TOOL, { ...byHeader, ...BY_HEADER }, sharing(orders(40)))).toBe(1 + 50);
  });

  it("asks once for each correlation ID and each error", async () => {
    const search = { key: "4711", includeRelated: true, top: 50 };
    const documents = (count: number, failed: number): Run[] =>
      Array.from({ length: count }, (_, n) => [
        { guid: `first${n}`, orderNumber: "4711", correlationId: `AGcorr${n}` },
        ...runs(failed, { correlationId: `AGcorr${n}`, status: "FAILED", error: "Refused" }, `next${n}-`),
      ]).flat();
    expect(await requestsOf(TOOL, search, { runs: documents(1, 0) })).toBe(1 + 1);
    expect(await requestsOf(TOOL, search, { runs: documents(3, 2) })).toBe(1 + 3 + 6);
    expect(await requestsOf(TOOL, search, { runs: documents(12, 4) })).toBe(1 + 10 + 20);
    // The custom headers of each related message, also of those of the other interface.
    expect(await requestsOf(TOOL, { ...search, ...BY_HEADER }, sharing(documents(3, 2)))).toBe(1 + 1 + 3 + 15 + 6);
    const both = { messageFilter: { ...BY_PROPERTIES.messageFilter, ...BY_HEADER.messageFilter } };
    expect(await requestsOf(TOOL, { ...search, ...both }, sharing(documents(3, 2)))).toBe(1 + 1 + 3 + 6 + 6);
  });
});

describe("sap_cpi_list_ended_messages", () => {
  const TOOL = "sap_cpi_list_ended_messages";
  const PAGE = "A page, whatever its length";
  const HEADERS = "In addition, with `headerNames`, for each message of the page (up to 100)";
  const ERROR = "In addition, for each message whose error text is read (up to `errorTexts`)";
  const DENSE =
    "In addition, for a page that starts with a second of more messages than it takes, for each 1,000 of them (up to 5,000)";
  const FURTHER = "A further page of the same second, for each 1,000 messages of it";
  /** So many messages that ended at the same time, before the last five minutes. */
  const atOnce = (count: number): MessageLogOptions => ({
    runs: Array.from({ length: count }, (_, n) => ({ guid: `m${n}`, hoursAgo: 2 })),
  });
  const count = (args: Record<string, unknown>, log: MessageLogOptions) => requestsOf(TOOL, args, log);

  it("sends the requests that docs/tools.md gives", async () => {
    expect(documentedRequests(TOOL)).toEqual({
      [PAGE]: "1",
      [HEADERS]: "1",
      [ERROR]: "1",
      [DENSE]: "1",
      [FURTHER]: "1",
      [LOGGING]: "1",
    });
    expect(await count({}, { runs: [] })).toBe(1);
    expect(await count({ top: 1000 }, { runs: runs(900) })).toBe(1);
    expect(await count({ top: 1000 }, { runs: runs(3000) })).toBe(1);
    for (const [top, messages] of [
      [40, 40],
      [1000, 100],
    ] as const) {
      expect(await count({ headerNames: ["order"], top }, { runs: runs(900) })).toBe(1 + messages);
    }
    expect(await count({ headerNames: ["order"], top: 1000 }, { runs: runs(7) })).toBe(1 + 7);

    const failed = { runs: runs(60, { status: "FAILED", error: "Refused" }) };
    expect(await count({ top: 60 }, failed)).toBe(1);
    expect(await count({ top: 60, errorTexts: 7 }, failed)).toBe(1 + 7);
    expect(await count({ top: 60, errorTexts: 50 }, failed)).toBe(1 + 50);

    for (const [messages, requests] of [
      [999, 1],
      [1000, 1],
      [1001, 2],
      [2500, 3],
      [5000, 5],
    ] as const) {
      expect(await count({ top: 50 }, atOnce(messages))).toBe(1 + requests);
      const { structuredContent } = await h.client.callTool({ name: TOOL, arguments: { top: 50 } });
      const { next } = (structuredContent as { page: { next: Record<string, unknown> } }).page;
      expect(await count({ top: 50, ...next }, atOnce(messages))).toBe(requests);
    }
  });
});

it("a deployment with these tools alone offers nothing else that asks SAP", async () => {
  await h.close();
  const tools = [
    "sap_cpi_find_messages_by_business_key",
    "sap_cpi_summarize_failures",
    "sap_cpi_get_process_health",
    "sap_cpi_list_ended_messages",
  ];
  h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_ALLOWED_TOOLS: tools.join(",") });
  expect((await h.client.listTools()).tools.map(({ name }) => name)).toEqual(tools);
  expect((await h.client.listResources()).resources).toEqual([]);
  expect(h.recorder.calls).toEqual([]);
});

it.each([
  ["sap_cpi_get_process_health", { integrationFlowId: "acme_orders" }],
  ["sap_cpi_summarize_failures", { integrationFlowId: "acme_orders" }],
  ["sap_cpi_find_messages_by_business_key", { key: "4711" }],
  ["sap_cpi_list_ended_messages", {}],
])("%s asks for the state of External Logging again after ten minutes", async (tool, args) => {
  const usual = await requestsOf(tool, args, { runs: FEW });
  vi.setSystemTime(NOW + 10 * 60_000);
  expect(await requestsOf(tool, args, { runs: FEW })).toBe(usual + 1);
  expect(await requestsOf(tool, args, { runs: FEW })).toBe(usual);
  expect(documentedRequests(tool)[LOGGING]).toBe("1");
});
