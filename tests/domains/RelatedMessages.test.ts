/**
 * tests/domains/RelatedMessages.test.ts
 *
 * includeRelated of sap_cpi_find_messages_by_business_key: a document that one flow logged and a later
 * one failed to process.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";
import { sapMessageLog, type MessageLogOptions, type Run } from "../support/sap-message-log.js";
import { closed, problemsOf } from "../support/structured-results.js";

const TOOL = "sap_cpi_find_messages_by_business_key";
const FINGERPRINT: unknown = expect.stringMatching(/^[0-9a-f]{12}$/);

let h: ConnectedHarness;
beforeEach(() => void captureStderr());
afterEach(async () => {
  await h.close();
});

async function tenant(runs: readonly Run[], options: MessageLogOptions = {}) {
  h = await connectHarness(CHARACTERIZATION_ENV);
  freezeNondeterminism();
  h.recorder.respondWith(sapMessageLog({ ...options, runs }));
}

interface Message {
  message_guid: string;
  status: string;
  started_at: string;
  fingerprint?: string;
  fingerprint_format?: string;
  untrusted: Record<string, string>;
  related?: Message[];
}
interface Structured {
  items: Message[];
  page: { truncated: boolean; total: number };
  basis: { notes?: string[] };
}

async function search(args: Record<string, unknown> = {}) {
  const schema = (await h.client.listTools()).tools.find(({ name }) => name === TOOL)?.outputSchema;
  const result = await h.client.callTool({ name: TOOL, arguments: { key: "4711", includeRelated: true, ...args } });
  // As it arrives at a client: without fields that hold `undefined`.
  const structured = JSON.parse(JSON.stringify(result.structuredContent)) as Structured;
  expect(problemsOf(closed(schema as Record<string, unknown>), structured)).toBeUndefined();
  const text = JSON.parse(textOf(result)) as { messages: Array<Record<string, unknown>>; complete: boolean };
  // Every error text has its fingerprint with the name of its rules, and nothing else has one.
  for (const message of structured.items.flatMap((item) => [item, ...(item.related ?? [])])) {
    const { message_guid: guid, fingerprint, fingerprint_format: format, untrusted } = message;
    const expected = untrusted["error"] === undefined ? [undefined, undefined] : [FINGERPRINT, "error-fingerprint/v2"];
    expect([fingerprint, format], guid).toEqual(expected);
  }
  return { structured, items: structured.items, text };
}

const lookups = () =>
  h.recorder.calls
    .map(({ url }) => new URL(url).searchParams)
    .filter((query) => query.get("$filter")?.startsWith("CorrelationId"));

/** An order that arrives, is mapped and can't be posted; and one that has nothing to do with it. */
const ORDER: readonly Run[] = [
  { guid: "receive", flow: "acme_orders", correlationId: "C1", orderNumber: "4711", hoursAgo: 5 },
  { guid: "map", flow: "acme_mapping", correlationId: "C1", hoursAgo: 4 },
  {
    guid: "post",
    flow: "acme_erp",
    correlationId: "C1",
    status: "FAILED",
    hoursAgo: 3,
    error: "Partner 100 is locked",
  },
  { guid: "other", flow: "acme_erp", correlationId: "C2", status: "FAILED", hoursAgo: 3, error: "Timeout" },
];

describe("related messages", () => {
  it("shows where a document failed after the flow that logged its number", async () => {
    await tenant(ORDER);
    const { items, text, structured } = await search();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ message_guid: "receive", status: "COMPLETED" });
    expect(items[0]?.related).toEqual([
      expect.objectContaining({
        message_guid: "map",
        status: "COMPLETED",
        untrusted: { integration_flow_id: "acme_mapping", correlation_id: "C1" },
      }),
      expect.objectContaining({
        message_guid: "post",
        status: "FAILED",
        started_at: "2025-12-31T21:00:00.000Z",
        untrusted: { integration_flow_id: "acme_erp", correlation_id: "C1", error: "Partner 100 is locked" },
      }),
    ]);
    expect(structured.page).toMatchObject({ truncated: false, total: 1 });
    expect(text.messages[0]).toMatchObject({
      messageGuid: "receive",
      related: [{ messageGuid: "map" }, { messageGuid: "post", error: "Partner 100 is locked" }],
    });
  });

  it("gives an error the fingerprint that it has in other messages and in the other tools", async () => {
    // Each text names the IDs of its message, and no rule would recognise these: the log of the message has to have them.
    const locked = (document: string, run: Partial<Run>): Run => ({
      guid: `post-${document}`,
      flow: "acme_erp",
      status: "FAILED",
      correlationId: `chain-${document}`,
      orderNumber: `invoice-${document}`,
      error: `The partner of invoice-${document} in chain-${document} is locked`,
      ...run,
    });
    const order: Run = { guid: "receive", correlationId: "chain-one", orderNumber: "4711", hoursAgo: 5 };
    await tenant([
      order,
      locked("one", { hoursAgo: 4 }),
      locked("two", { hoursAgo: 3, headers: { order: "4712" } }),
      { guid: "other", flow: "acme_erp", status: "FAILED", hoursAgo: 2, error: "Timeout" },
    ]);

    const asRelated = await search();
    const asHit = await search({ key: "invoice-two" });
    const byHeader = await search({ key: "4712", searchIn: "custom_header", headerName: "order" });
    const [{ fingerprint } = {}] = asRelated.items[0]?.related ?? [];
    expect(fingerprint).toEqual(FINGERPRINT);
    expect([asHit, byHeader].map(({ items }) => items.map((message) => message.fingerprint))).toEqual([
      [fingerprint],
      [fingerprint],
    ]);

    const summary = await h.client.callTool({ name: "sap_cpi_summarize_failures", arguments: {} });
    const { items } = summary.structuredContent as { items: Array<{ errors: Array<Record<string, unknown>> }> };
    expect(items[0]?.errors.map((error) => [error["fingerprint"], error["messages"]])).toEqual([
      [expect.not.stringMatching(fingerprint ?? ""), 1],
      [fingerprint, 2],
    ]);

    // The text says the same.
    const inText = { fingerprint, fingerprintFormat: "error-fingerprint/v2" };
    expect(asRelated.text.messages).toEqual([
      expect.objectContaining({ messageGuid: "receive", related: [expect.objectContaining(inText)] }),
    ]);
    expect(asRelated.text.messages[0]).not.toHaveProperty("fingerprint");
    expect(asHit.text.messages).toEqual([expect.objectContaining({ messageGuid: "post-two", ...inText })]);
  });

  it("has no fingerprint for an error without a text in SAP's log", async () => {
    const failed = { status: "FAILED", correlationId: "C1" };
    await tenant([
      { guid: "receive", ...failed, orderNumber: "4711", hoursAgo: 5 },
      { guid: "blank", ...failed, error: " \n", hoursAgo: 4 },
      { guid: "post", ...failed, error: "Timeout", hoursAgo: 3 },
    ]);
    const { items, text } = await search();
    const chain = items.flatMap((item) => [item, ...(item.related ?? [])]);
    expect(chain.map((message) => [message.message_guid, message.fingerprint !== undefined])).toEqual([
      ["receive", false],
      ["blank", false],
      ["post", true],
    ]);
    for (const name of ["error", "fingerprint", "fingerprintFormat"]) expect(text.messages[0]).not.toHaveProperty(name);
  });

  it("asks by the ID alone, so that the limits of the search don't hide a later message", async () => {
    await tenant(ORDER);
    const { items } = await search({ sinceHours: 24, integrationFlowId: "acme_orders", status: "COMPLETED" });
    expect(items[0]?.related?.map((message) => message.message_guid)).toEqual(["map", "post"]);
    expect(lookups().map((query) => [query.get("$filter"), query.get("$orderby")])).toEqual([
      ["CorrelationId eq 'C1'", "LogStart"],
    ]);
  });

  it("works for hits of a custom header", async () => {
    const runs = ORDER.map((run) => (run.guid === "receive" ? { ...run, headers: { order: "4711" } } : run));
    await tenant(runs);
    const { items } = await search({ searchIn: "custom_header", headerName: "order" });
    expect(items[0]?.related?.map((message) => message.message_guid)).toEqual(["map", "post"]);
  });

  it("names a message once when several hits share an ID, and gives a hit its error", async () => {
    await tenant(ORDER.map((run) => (run.guid === "map" ? run : { ...run, orderNumber: "4711" })));
    const { items } = await search();
    // The hits come newest first; the chain stands with the first of them.
    expect(
      items.map(({ message_guid: guid, untrusted, related }) => [guid, untrusted["error"], related?.length]),
    ).toEqual([
      ["post", "Partner 100 is locked", 1],
      ["other", "Timeout", undefined],
      ["receive", undefined, undefined],
    ]);
    expect(lookups()).toHaveLength(2);
  });

  it("asks for nothing more without the option, or without a correlation ID", async () => {
    await tenant(ORDER);
    const { items } = await search({ includeRelated: false });
    expect(items[0]).not.toHaveProperty("related");
    expect(lookups()).toEqual([]);
    await h.close();

    await tenant([{ guid: "alone", orderNumber: "4711" }]);
    expect((await search()).items).toHaveLength(1);
    expect(lookups()).toEqual([]);
  });

  it.each([
    ["have no number", null],
    ["count their own entries only", String],
  ])("says that a document went through more messages, also when SAP's lists %s", async (_, inlineCount) => {
    const chain = (length: number): Run[] =>
      Array.from({ length }, (_, n) => ({
        guid: `step${n}`,
        correlationId: "C1",
        hoursAgo: 5 - n / 100,
        ...(n === 0 && { orderNumber: "4711" }),
      }));
    await tenant(chain(50), { inlineCount });
    expect((await search()).text.complete).toBe(true);
    await h.close();

    await tenant(chain(51), { inlineCount });
    const { structured, items, text } = await search();
    expect(items[0]?.related?.at(-1)?.message_guid).toBe("step49");
    expect(text.complete).toBe(false);
    expect(structured.basis.notes).toEqual([
      "For 1 correlation ID, SAP has more than 50 messages; the first ones were read.",
    ]);
  });

  it("believes SAP when a list says that there are more messages than it holds", async () => {
    await tenant(ORDER, { inlineCount: () => "60" });
    const { structured, text } = await search();
    expect(text.complete).toBe(false);
    expect(structured.basis.notes).toEqual([
      "For 1 correlation ID, SAP has more than 50 messages; the first ones were read.",
    ]);
  });

  it("says what it left out: correlation IDs, messages and error texts", async () => {
    const many = (count: number, run: (n: number) => Run) => Array.from({ length: count }, (_, n) => run(n));
    await tenant([
      ...many(12, (n) => ({ guid: `hit${n}`, correlationId: `C${n}`, orderNumber: "4711", hoursAgo: 1 + n })),
      ...many(60, (n) => ({
        guid: `step${n}`,
        correlationId: "C0",
        status: "FAILED",
        error: "Refused",
        hoursAgo: 0.9 - n / 100,
      })),
    ]);
    const { structured, items, text } = await search({ top: 20 });
    expect(structured.basis.notes).toEqual([
      "Related messages were read for 10 of 12 correlation IDs.",
      "For 1 correlation ID, SAP has more than 50 messages; the first ones were read.",
      "Error texts were read for 20 of 49 messages.",
    ]);
    expect(items[0]?.related).toHaveLength(49);
    expect(items[0]?.related?.filter((message) => message.fingerprint !== undefined)).toHaveLength(20);
    expect(structured.page).toMatchObject({ truncated: true, total: 12 });
    expect(text.complete).toBe(false);
  });
});
