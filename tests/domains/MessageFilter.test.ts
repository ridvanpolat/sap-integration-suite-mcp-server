/**
 * tests/domains/MessageFilter.test.ts
 *
 * ADR 0027: `messageFilter` narrows three tools to the messages of one interface. Whatever a tool counts or shows then
 * is about these alone, or the call fails. The tools ask SAP in several ways, depending on the number of messages, so
 * the results are compared with those of a tenant that has no other messages.
 */

import { afterEach, describe, expect, it } from "vitest";
import * as fc from "fast-check";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { runs, sapError, sapMessageLog, type MessageLogOptions, type Run } from "../support/sap-message-log.js";
import { closed, problemsOf } from "../support/structured-results.js";

const HEALTH = "sap_cpi_get_process_health";
const FAILURES = "sap_cpi_summarize_failures";
const SEARCH = "sap_cpi_find_messages_by_business_key";
type Args = Readonly<Record<string, unknown>>;
interface Filter {
  readonly sender?: string;
  readonly receiver?: string;
  readonly applicationMessageType?: string;
  readonly customHeader?: { readonly name: string; readonly value: string };
}

let h: ConnectedHarness | undefined;
let schemas: ReadonlyMap<string, Record<string, unknown>>;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function tenant(log: MessageLogOptions | StubResponder) {
  if (!h) {
    h = await connectHarness(CHARACTERIZATION_ENV);
    freezeNondeterminism();
    const { tools } = await h.client.listTools();
    schemas = new Map(tools.map(({ name, outputSchema }) => [name, closed(outputSchema ?? {})]));
  }
  h.recorder.respondWith(typeof log === "function" ? log : sapMessageLog(log));
  h.recorder.calls.length = 0;
}

interface Basis {
  readonly filtered_by?: string[];
  readonly notes?: string[];
}
interface Structured {
  readonly basis: Basis;
  readonly item?: Record<string, unknown> & { messages: Record<string, number> };
  readonly items?: Array<
    Record<string, unknown> & { message_guid?: string; related?: Array<{ message_guid: string }> }
  >;
  readonly page?: Record<string, unknown>;
  readonly summary?: Record<string, unknown>;
  readonly error_code?: string;
}

/** Both forms of a result, as they arrive at a client. */
async function call(tool: string, args: Args = {}) {
  const all = tool === HEALTH ? { integrationFlowId: "acme_orders", ...args } : args;
  const result = await h!.client.callTool({ name: tool, arguments: all });
  const structured = JSON.parse(JSON.stringify(result.structuredContent)) as Structured;
  expect(problemsOf(schemas.get(tool)!, structured)).toBeUndefined();
  return { isError: result.isError === true, body: textOf(result), structured };
}

/** The parts of a query that a test is about. */
const sent = (path = "") =>
  h!.recorder.calls
    .filter(({ kind, url }) => kind === "api" && decodeURIComponent(url).includes(path))
    .map(({ url }) => new URL(url));
const optionOf = (name: string) => sent("/MessageProcessingLogs").map(({ searchParams }) => searchParams.get(name));

const byHeader = (value: string, name = "interface"): Filter => ({ customHeader: { name, value } });
const fits = (run: Run, only: Filter) =>
  (only.sender === undefined || run.sender === only.sender) &&
  (only.receiver === undefined || run.receiver === only.receiver) &&
  (only.applicationMessageType === undefined || run.messageType === only.applicationMessageType) &&
  (only.customHeader === undefined || run.headers?.[only.customHeader.name] === only.customHeader.value);

/** A flow that two interfaces share: the orders fail, and the invoices get through. */
const SHARED: readonly Run[] = [
  ...runs(6, { sender: "SHOP", receiver: "ERP", messageType: "Orders", headers: { interface: "ORDERS" } }, "order"),
  ...runs(
    3,
    {
      sender: "SHOP",
      receiver: "ERP",
      messageType: "Orders",
      headers: { interface: "ORDERS" },
      status: "FAILED",
      error: "Refused",
      hoursAgo: 0.5,
    },
    "failed-order",
  ),
  ...runs(
    40,
    { sender: "SHOP", receiver: "BANK", messageType: "Invoices", headers: { interface: "INVOICES" } },
    "invoice",
  ),
];

// ---------------------------------------------------------------------------
// The numbers
// ---------------------------------------------------------------------------

describe("a result with messageFilter", () => {
  it("has the numbers of one interface, and the deployment of the whole flow", async () => {
    await tenant({ runs: SHARED });
    const orders = (await call(HEALTH, { messageFilter: { receiver: "ERP" } })).structured;
    expect(orders.item).toMatchObject({
      verdict: "degraded",
      deployment: { status: "STARTED" },
      messages: { completed: 6, failed: 3, total: 9 },
      failure_rate: 0.3333,
      newest_error: { message_guid: "failed-order0" },
      errors_since_last_completed: 3,
    });
    const invoices = (await call(HEALTH, { messageFilter: { receiver: "BANK" } })).structured;
    expect(invoices.item).toMatchObject({ verdict: "healthy", messages: { completed: 40, failed: 0, total: 40 } });
    expect(invoices.item).not.toHaveProperty("newest_error");

    await tenant({ runs: SHARED, deployment: "ERROR" });
    const stopped = (await call(HEALTH, { messageFilter: { receiver: "BANK" } })).structured;
    expect(stopped.item).toMatchObject({
      verdict: "failing",
      deployment: { status: "ERROR" },
      messages: { failed: 0 },
    });
  });

  it("says which parts of the filter it was made with, and what the numbers leave out", async () => {
    await tenant({ runs: SHARED });
    const all: Filter = {
      sender: "SHOP",
      receiver: "ERP",
      applicationMessageType: "Orders",
      ...byHeader("ORDERS"),
    };
    const names = ["sender", "receiver", "application_message_type", "custom_header"];
    for (const [tool, args] of [
      [HEALTH, {}],
      [FAILURES, {}],
      [SEARCH, { key: "4711" }],
    ] as const) {
      const { structured, body } = await call(tool, { ...args, messageFilter: all });
      expect(structured.basis.filtered_by).toEqual(names);
      expect(structured.basis.notes).toContainEqual(expect.stringMatching(/^Only the messages that fit messageFilter/));
      const text = (JSON.parse(body) as { basis: { filteredBy: string[]; notes: string[] } }).basis;
      expect([text.filteredBy, text.notes]).toEqual([names, structured.basis.notes]);
      for (const [name, only] of Object.entries(all)) {
        const one = (await call(tool, { ...args, messageFilter: { [name]: only as unknown } })).structured.basis;
        expect(one.filtered_by).toEqual([names[Object.keys(all).indexOf(name)]]);
      }
      const without = await call(tool, args);
      expect(without.structured.basis).not.toHaveProperty("filtered_by");
      expect(without.body).not.toMatch(/filteredBy|messageFilter/);
    }
  });

  it("covers only messages that fit every part of it", async () => {
    await tenant({ runs: SHARED });
    const total = async (messageFilter: Filter) =>
      (await call(HEALTH, { messageFilter })).structured.item?.messages["total"];
    expect(await total({ sender: "SHOP" })).toBe(49);
    expect(await total({ sender: "SHOP", receiver: "ERP" })).toBe(9);
    expect(await total({ receiver: "ERP", applicationMessageType: "Invoices" })).toBe(0);
    expect(await total({ receiver: "ERP", ...byHeader("INVOICES") })).toBe(0);
    expect(await total({ receiver: "BANK", ...byHeader("INVOICES") })).toBe(40);
  });

  it("compares exactly with what the log holds", async () => {
    const written = ["ERP", "erp", "ERP ", "ERP,CRM", "ERP2"];
    await tenant({ runs: written.map((receiver) => ({ guid: receiver.replaceAll(/\W/g, "-"), receiver })) });
    for (const receiver of written) {
      const { item } = (await call(HEALTH, { messageFilter: { receiver } })).structured;
      expect(item?.messages["total"]).toBe(1);
    }
    for (const receiver of ["CRM", "ER", "ERP, CRM", "E*"]) {
      const { item } = (await call(HEALTH, { messageFilter: { receiver } })).structured;
      expect(item).toMatchObject({ verdict: "no_messages", messages: { total: 0 } });
    }
  });

  it("takes any text as a value, not as a part of the query", async () => {
    const texts = ["O'Neill & Söhne +50%", "x' or Status eq 'FAILED", "a and b", "#1?&$filter=x"];
    for (const text of texts) {
      await tenant({ runs: [...SHARED, { guid: "one", sender: text, receiver: text, messageType: text }] });
      for (const name of ["sender", "receiver", "applicationMessageType"]) {
        const { item } = (await call(HEALTH, { messageFilter: { [name]: text } })).structured;
        expect(item?.messages).toMatchObject({ completed: 1, total: 1 });
      }
    }
    const value = "& Söhne +50% and Status eq #1?&$top=x";
    await tenant({ runs: [...SHARED, { guid: "one", headers: { "Order no.": value } }] });
    const { item } = (await call(HEALTH, { messageFilter: byHeader(value, "Order no.") })).structured;
    expect(item?.messages["total"]).toBe(1);
  });
});

/** Runs of a flow that several interfaces share, a few of which carry no value yet. */
const sharedLog = (max: number) =>
  fc
    .array(
      fc.record({
        status: fc.constantFrom("COMPLETED", "COMPLETED", "FAILED", "ESCALATED", "RETRY", "PROCESSING", "DISCARDED"),
        minutesAgo: fc.integer({ min: 0, max: 1300 }),
        ranMs: fc.constantFrom(500, 90_000, null),
        sender: fc.constantFrom("SHOP", "CRM", null),
        receiver: fc.constantFrom("ERP", "BANK"),
        messageType: fc.constantFrom("Orders", undefined),
        header: fc.constantFrom("ORDERS", "INVOICES", undefined),
        error: fc.constantFrom("Refused", "Timeout"),
        flow: fc.constantFrom("acme_orders", "acme_orders", "acme_erp"),
      }),
      { maxLength: max },
    )
    .map((list): Run[] =>
      list.map(({ minutesAgo, header, ...run }, n) => ({
        ...run,
        guid: `m${n}`,
        // Each at another time, so that the order of the results is the same on both tenants.
        hoursAgo: (minutesAgo + n / 1000) / 60 + 0.03,
        orderNumber: "4711",
        correlationId: `C${n % 7}`,
        ...(header && { headers: { interface: header } }),
      })),
    );
const anyFilter = fc
  .record(
    {
      sender: fc.constantFrom("SHOP", "CRM"),
      receiver: fc.constantFrom("ERP", "BANK"),
      applicationMessageType: fc.constant("Orders"),
      customHeader: fc.constantFrom("ORDERS", "INVOICES").map((value) => ({ name: "interface", value })),
    },
    { requiredKeys: [] },
  )
  .filter((filter) => Object.keys(filter).length > 0);

/** A result without what only a filtered one says. */
function comparable({ basis: { filtered_by: _, notes = [], ...basis }, ...result }: Structured): object {
  const rest = notes.filter((note) => !note.includes("messageFilter"));
  return { ...result, basis: { ...basis, ...(rest.length > 0 && { notes: rest }) } };
}

describe("a result with messageFilter is the one of a tenant without the other messages", () => {
  const compared = async (log: readonly Run[], messageFilter: Filter, tool: string, args: Args) => {
    await tenant({ runs: log });
    const filtered = await call(tool, { ...args, messageFilter });
    await tenant({ runs: log.filter((run) => fits(run, messageFilter)) });
    const alone = await call(tool, args);
    expect(filtered.isError).toBe(false);
    expect(comparable(filtered.structured)).toEqual(comparable(alone.structured));
  };
  const calls: ReadonlyArray<[string, Args]> = [
    [HEALTH, {}],
    [HEALTH, { sinceHours: 5 }],
    [FAILURES, { integrationFlowId: "acme_orders" }],
    [FAILURES, { maxMessages: 3 }],
    [SEARCH, { key: "4711", top: 5 }],
    [SEARCH, { key: "4711", top: 50, status: "FAILED", integrationFlowId: "acme_orders", includeRelated: true }],
  ];

  it.each(calls)("%s %j, few messages", async (tool, args) => {
    await fc.assert(
      fc.asyncProperty(sharedLog(30), anyFilter, (log, only) => compared(log, only, tool, args)),
      { numRuns: 40 },
    );
  });

  // More than one list holds, so that SAP is asked for each status.
  it.each(calls.slice(0, 5))("%s %j, many messages", async (tool, args) => {
    const more = { sender: "SHOP", receiver: "ERP", messageType: "Orders", headers: { interface: "ORDERS" } };
    const history = runs(230, { ...more, hoursAgo: 4, orderNumber: "4711" }, "old");
    await fc.assert(
      fc.asyncProperty(sharedLog(60), anyFilter, (log, only) => compared([...log, ...history], only, tool, args)),
      { numRuns: 12 },
    );
  });
});

// ---------------------------------------------------------------------------
// The input
// ---------------------------------------------------------------------------

describe("messageFilter as an input", () => {
  it.each<[string, unknown]>([
    ["nothing", {}],
    ["a misspelled name", { sendr: "SHOP" }],
    ["a misspelled name next to a right one", { receiver: "ERP", messageType: "Orders" }],
    ["an empty text", { sender: "" }],
    ["null", { sender: null }],
    ["a list", { receiver: ["ERP", "BANK"] }],
    ["a header without a value", { customHeader: { name: "interface" } }],
    ["a header with more", { customHeader: { name: "interface", value: "ORDERS", operator: "ne" } }],
    ["a text", "SHOP"],
  ])("is refused with %s, before SAP is asked", async (_, messageFilter) => {
    await tenant({ runs: SHARED });
    for (const [tool, args] of [
      [HEALTH, {}],
      [FAILURES, {}],
      [SEARCH, { key: "4711" }],
    ] as const) {
      const { isError, structured } = await call(tool, { ...args, messageFilter });
      expect([isError, structured.error_code]).toEqual([true, "INVALID_REQUEST"]);
    }
    expect(sent()).toEqual([]);
  });

  it("is refused with an apostrophe in a custom header, because SAP doesn't say how to write one", async () => {
    await tenant({ runs: SHARED });
    for (const customHeader of [
      { name: "interface", value: "O'Neill" },
      { name: "the shop's", value: "1" },
    ]) {
      const { isError, body } = await call(HEALTH, { messageFilter: { customHeader } });
      expect(isError).toBe(true);
      expect(body).toContain("SAP doesn't document how to filter by a custom header with an apostrophe");
    }
    expect(sent()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Requests to SAP
// ---------------------------------------------------------------------------

describe("the requests of a call with messageFilter", () => {
  it("all have it in SAP's own query, also for a flow with many messages", async () => {
    const many = [...runs(260, { sender: "SHOP", headers: { interface: "ORDERS" } }), ...SHARED];
    await tenant({ runs: many });
    await call(HEALTH, { messageFilter: { sender: "SHOP", receiver: "ERP", applicationMessageType: "Orders" } });
    await call(HEALTH, { messageFilter: { sender: "SHOP" } });
    await call(FAILURES, { messageFilter: { sender: "SHOP" } });
    expect(sent("/MessageProcessingLogs").length).toBeGreaterThan(10);
    const lists = sent("/MessageProcessingLogs").filter(({ pathname }) => pathname.endsWith("/MessageProcessingLogs"));
    for (const { searchParams } of lists) expect(searchParams.get("$filter")).toContain("Sender eq 'SHOP'");
    expect(optionOf("$filter")[0]).toMatch(
      /^IntegrationFlowName eq 'acme_orders' and Sender eq 'SHOP' and Receiver eq 'ERP' and ApplicationMessageType eq 'Orders' and LogStart ge /,
    );
    expect(optionOf("filterCustomHeaderProperties").filter((option) => option !== null)).toEqual([]);
  });

  it("use SAP's option for a custom header in lists alone, and ask once whether the tenant applies it", async () => {
    await tenant({ runs: [...runs(260, { headers: { interface: "ORDERS" } }), ...SHARED] });
    await call(HEALTH, { messageFilter: byHeader("ORDERS") });
    const options = sent("/MessageProcessingLogs")
      .filter(({ pathname }) => !pathname.includes("ErrorInformation"))
      .map(({ searchParams }) => searchParams.get("filterCustomHeaderProperties"));
    expect(options.length).toBeGreaterThan(6);
    const nobodys = "'interface' eq '(a value that no message has)'";
    expect(options.filter((option) => option === nobodys)).toHaveLength(1);
    expect(options.indexOf(nobodys)).toBe(1);
    expect(new Set(options)).toEqual(new Set(["'interface' eq 'ORDERS'", nobodys]));
    expect(sent("/$count")).toEqual([]);
  });

  it("don't ask whether an empty list was filtered", async () => {
    await tenant({ runs: SHARED });
    await call(FAILURES, { messageFilter: byHeader("RETURNS") });
    // The messages of the window and those from before it, and no request with a value that no message has.
    expect(optionOf("filterCustomHeaderProperties")).toEqual(Array(2).fill("'interface' eq 'RETURNS'"));
  });
});

describe("a list that is full of messages with the custom header", () => {
  const exactly = (count: number): Run[] => [
    ...runs(count, { orderNumber: "4711", headers: { interface: "ORDERS" } }),
    ...runs(20, { orderNumber: "4711", headers: { interface: "INVOICES" } }, "invoice"),
  ];
  const search = (top: number) => call(SEARCH, { key: "4711", top, messageFilter: byHeader("ORDERS") });

  it("goes on if there are more, and the number of all is right", async () => {
    for (const [count, top] of [
      [5, 5],
      [6, 5],
      [1, 1],
      [2, 1],
      [4, 5],
      [30, 5],
    ] as const) {
      await tenant({ runs: exactly(count) });
      const { items, page } = (await search(top)).structured;
      expect(items).toHaveLength(Math.min(count, top));
      expect(page).toMatchObject({ total: count, truncated: count > top });
      expect(sent("/$count")).toEqual([]);
    }
  });

  it.each([
    ["have no number", null],
    ["count their own entries only", String],
  ])("fails if SAP's lists %s, and works where that isn't needed", async (_, inlineCount) => {
    await tenant({ runs: exactly(30), inlineCount });
    const { isError, structured, body } = await search(5);
    expect([isError, structured.error_code]).toEqual([true, "UPSTREAM_INVALID_RESPONSE"]);
    expect(body).toContain("don't say how many messages match");
    for (const top of [30, 40]) expect((await search(top)).structured.page).toMatchObject({ total: 30 });
    // The other filters are part of a count.
    await tenant({ runs: runs(30, { orderNumber: "4711", sender: "SHOP" }), inlineCount });
    const bySender = await call(SEARCH, { key: "4711", top: 5, messageFilter: { sender: "SHOP" } });
    expect(bySender.structured.page).toMatchObject({ total: 30 });
  });
});

// ---------------------------------------------------------------------------
// Tenants that don't filter
// ---------------------------------------------------------------------------

/** One call of each tool that finds messages in SHARED. */
const NUMBERED = SHARED.map((run) => ({ ...run, orderNumber: "4711" }));
const EVERY_TOOL: ReadonlyArray<[string, Args]> = [
  [HEALTH, {}],
  [FAILURES, {}],
  [FAILURES, { integrationFlowId: "acme_orders" }],
  [SEARCH, { key: "4711" }],
];

describe("a tenant that leaves the filter out without a word", () => {
  it.each<[string, Filter, MessageLogOptions]>([
    ["the sender", { sender: "CRM" }, { ignores: ["Sender"] }],
    ["the receiver", { receiver: "BANK" }, { ignores: ["Receiver"] }],
    ["the type", { applicationMessageType: "Orders" }, { ignores: ["ApplicationMessageType"] }],
    ["the custom header", byHeader("ORDERS"), { ignoresHeaderFilter: "in lists" }],
    ["the custom header in the number of a list", byHeader("ORDERS"), { ignoresHeaderFilter: "in their number" }],
  ])("gets no numbers: %s", async (_, messageFilter, how) => {
    for (const [tool, args] of EVERY_TOOL) {
      await tenant({ runs: NUMBERED, ...how });
      const { isError, structured, body } = await call(tool, { ...args, messageFilter });
      expect([isError, structured.error_code]).toEqual([true, "NOT_AVAILABLE"]);
      expect(body).toContain("This tenant doesn't apply messageFilter as SAP documents it");
      expect(body).not.toMatch(/\d/);
    }
  });

  it("gets none either if its lists have no number that shows it", async () => {
    for (const [tool, args] of EVERY_TOOL) {
      await tenant({ runs: NUMBERED.slice(0, 3), ignoresHeaderFilter: "in lists", inlineCount: null });
      const { isError, structured } = await call(tool, { ...args, messageFilter: byHeader("ORDERS") });
      expect([isError, structured.error_code]).toEqual([true, "NOT_AVAILABLE"]);
    }
  });

  it("gets none either if SAP leaves out the property", async () => {
    await tenant({ runs: NUMBERED.map((run) => ({ ...run, sender: undefined })), ignores: ["Sender"] });
    for (const [tool, args] of EVERY_TOOL) {
      expect((await call(tool, { ...args, messageFilter: { sender: "SHOP" } })).isError).toBe(true);
    }
  });
});

describe("a tenant that refuses the filter", () => {
  const refusing =
    (refusal: () => Response): StubResponder =>
    (request) =>
      /Sender eq|filterCustomHeaderProperties/.test(request.url.search.replaceAll("+", " "))
        ? refusal()
        : sapMessageLog({ runs: NUMBERED })(request);

  describe.each([400, 404, 500, 501])("with %i", (status) => {
    it.each(EVERY_TOOL)("fails the call, and the error names the filter: %s %o", async (tool, args) => {
      for (const [messageFilter, name] of [
        [{ sender: "SHOP" }, "sender"],
        [byHeader("ORDERS"), "custom_header"],
      ] as const) {
        // After some answers of this kind the server pauses its requests, which isn't the point here.
        await h?.close();
        h = undefined;
        await tenant(refusing(() => sapError(status, "Property is not filterable")));
        const { isError, structured, body } = await call(tool, { ...args, messageFilter });
        expect([isError, structured.error_code]).toEqual([
          true,
          { 400: "UPSTREAM_BAD_REQUEST", 404: "UPSTREAM_NOT_FOUND" }[status] ?? "UPSTREAM_ERROR",
        ]);
        expect(body).toContain(`SAP refused a request with messageFilter (${name}): `);
        expect(body).toContain("Property is not filterable");
        expect(structured).toMatchObject({ retryable: false });
      }
    });
  });

  it("when messages are counted fails the call in the same way", async () => {
    const log = sapMessageLog({ runs: runs(260, { sender: "SHOP" }), inlineCount: null });
    await tenant((request) => (request.url.pathname.endsWith("/$count") ? sapError(400) : log(request)));
    const { isError, body } = await call(HEALTH, { messageFilter: { sender: "SHOP" } });
    expect(isError).toBe(true);
    expect(body).toContain("SAP refused a request with messageFilter (sender): ");
  });

  it("for another reason keeps that reason", async () => {
    await tenant(refusing(() => sapError(403, "Role is missing")));
    const { body } = await call(HEALTH, { messageFilter: { sender: "SHOP" } });
    expect(body).toMatch(/^\[UPSTREAM_FORBIDDEN\]/);
    expect(body).not.toContain("messageFilter");
  });
});

// ---------------------------------------------------------------------------
// Search by a business key
// ---------------------------------------------------------------------------

describe("a search by a custom header property", () => {
  const search = (args: Args) => call(SEARCH, { key: "4711", searchIn: "custom_header", headerName: "order", ...args });
  const order = (name: string, run: Partial<Run> = {}): Run => ({
    guid: name,
    hoursAgo: 1,
    ...run,
    headers: { order: "4711", ...run.headers },
  });

  it("shows the messages with the key that fit", async () => {
    await tenant({
      runs: [
        order("a", { sender: "SHOP", headers: { interface: "ORDERS" } }),
        order("b", { sender: "CRM", headers: { interface: "ORDERS" }, hoursAgo: 2 }),
        order("c", { sender: "SHOP", headers: { interface: "INVOICES" }, hoursAgo: 3 }),
        { guid: "d", sender: "SHOP", headers: { interface: "ORDERS" } },
        // The value of one property under the name of another.
        order("e", { headers: { channel: "ORDERS" }, hoursAgo: 4 }),
      ],
    });
    const guids = async (messageFilter: Filter) => {
      const { items, page } = (await search({ messageFilter })).structured;
      expect(page).toMatchObject({ total: items?.length, truncated: false });
      return items?.map(({ message_guid: guid }) => guid);
    };
    expect(await guids({ sender: "SHOP" })).toEqual(["a", "c"]);
    expect(await guids(byHeader("ORDERS"))).toEqual(["a", "b"]);
    expect(await guids({ sender: "SHOP", ...byHeader("ORDERS") })).toEqual(["a"]);
    expect(await guids(byHeader("4711", "order"))).toEqual(["a", "b", "c", "e"]);
    expect(await guids(byHeader("RETURNS"))).toEqual([]);
    expect(await guids(byHeader("orders"))).toEqual([]);
  });

  it("looks at the custom headers of 50 messages, and says so if there are more", async () => {
    const orders = (count: number) =>
      Array.from({ length: count }, (_, n) =>
        order(`m${n}`, { hoursAgo: 1 + n / 100, headers: { interface: n % 2 ? "INVOICES" : "ORDERS" } }),
      );
    await tenant({ runs: orders(50) });
    const all = (await search({ top: 50, messageFilter: byHeader("ORDERS") })).structured;
    expect(all.page).toMatchObject({ returned: 25, total: 25, truncated: false });
    expect(sent("/CustomHeaderProperties")).toHaveLength(50);

    await tenant({ runs: orders(51) });
    const some = (await search({ top: 50, messageFilter: byHeader("ORDERS") })).structured;
    expect(some.page).toMatchObject({ returned: 25, truncated: true });
    expect(some.page).not.toHaveProperty("total");
    expect(some.basis.notes?.[0]).toBe(
      "Of the 51 messages with this key, the latest 50 were looked at for the custom header of messageFilter.",
    );
    expect(sent("/CustomHeaderProperties")).toHaveLength(50);
  });
});

describe("related messages", () => {
  const PATH: readonly Run[] = [
    { guid: "in", correlationId: "C1", orderNumber: "4711", receiver: "ERP", hoursAgo: 5, headers: { interface: "A" } },
    { guid: "erp", correlationId: "C1", receiver: "ERP", hoursAgo: 4, headers: { interface: "A" }, flow: "acme_erp" },
    {
      guid: "bank",
      correlationId: "C1",
      receiver: "BANK",
      hoursAgo: 3,
      status: "FAILED",
      error: "Refused",
      headers: { interface: "B" },
      flow: "acme_bank",
    },
  ];
  const search = (messageFilter: Filter) => call(SEARCH, { key: "4711", includeRelated: true, messageFilter });

  it.each<[string, Filter]>([
    ["a receiver", { receiver: "ERP" }],
    ["a custom header", byHeader("A")],
  ])("that don't fit %s aren't shown, and a note says how many", async (_, messageFilter) => {
    await tenant({ runs: PATH });
    const { structured, body } = await search(messageFilter);
    expect(structured.items?.map(({ related }) => related?.map(({ message_guid: guid }) => guid))).toEqual([["erp"]]);
    expect(structured.page).toMatchObject({ total: 1, truncated: false });
    expect(structured.basis.notes?.[0]).toBe("Of the related messages, 1 doesn't fit messageFilter and isn't shown.");
    expect(body).not.toMatch(/bank/i);
    // Its error isn't read either.
    expect(sent("ErrorInformation")).toEqual([]);
  });

  it("have to fit every part", async () => {
    await tenant({ runs: PATH.map((run) => ({ ...run, headers: { interface: "A" } })) });
    const { items } = (await search({ receiver: "ERP", ...byHeader("A") })).structured;
    expect(items?.map(({ related }) => related?.map(({ message_guid: guid }) => guid))).toEqual([["erp"]]);
  });

  it("are asked for their custom headers one by one, and only if the rest of the filter fits", async () => {
    await tenant({ runs: PATH });
    await search({ receiver: "ERP", ...byHeader("A") });
    // `in` was found by its number, and SAP applied the filter to it.
    expect(sent("/CustomHeaderProperties").map(({ pathname }) => decodeURIComponent(pathname))).toEqual([
      "/api/v1/MessageProcessingLogs('erp')/CustomHeaderProperties",
    ]);
  });

  it("are looked at up to 50 of them, and a note says so if there are more", async () => {
    const documents = (count: number): Run[] =>
      Array.from({ length: 2 }, (_, document) => [
        { guid: `in${document}`, correlationId: `C${document}`, orderNumber: "4711", headers: { interface: "A" } },
        ...Array.from({ length: count }, (_, n) => ({
          guid: `d${document}-${n}`,
          correlationId: `C${document}`,
          hoursAgo: 1 - n / 1000,
          headers: { interface: n % 2 ? "B" : "A" },
        })),
      ]).flat();
    await tenant({ runs: documents(25) });
    const all = (await search(byHeader("A"))).structured;
    expect(sent("/CustomHeaderProperties")).toHaveLength(50);
    expect(all.page).toMatchObject({ truncated: false });
    expect(all.basis.notes).toContain("Of the related messages, 24 don't fit messageFilter and aren't shown.");

    await tenant({ runs: documents(30) });
    const some = (await search(byHeader("A"))).structured;
    expect(sent("/CustomHeaderProperties")).toHaveLength(50);
    expect(some.page).toMatchObject({ truncated: true });
    expect(some.items?.map(({ related }) => related?.length)).toEqual([15, 10]);
    expect(some.basis.notes?.slice(0, 2)).toEqual([
      "Of 60 related messages, the first 50 were looked at for the custom header of messageFilter.",
      "Of the related messages, 25 don't fit messageFilter and aren't shown.",
    ]);
  });
});
