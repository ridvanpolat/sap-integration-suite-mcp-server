/**
 * tests/domains/MessagingQueues.test.ts
 *
 * sap_cpi_manage_messaging_queues against a stand-in that answers as SAP documents it
 * (specs/CloudIntegration/MessageStore.yaml): numbers and times as text, `$top` ignored, a page size of
 * 100 to 10,000 and a list that is cut at it without a word. ADR 0018 says which messages a move or a
 * retry may touch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";
import { closed, problemsOf } from "../support/structured-results.js";

const TOOL = "sap_cpi_manage_messaging_queues";
const NOW = Date.UTC(2026, 0, 1);
const HOUR = 3_600_000;

interface Message {
  readonly id: string;
  readonly failed?: boolean;
  readonly mplId?: string;
  readonly correlationId?: string;
  readonly sender?: string;
  readonly createdAt?: number;
}

const json = (d: unknown) => Response.json({ d });
const refused = (status: number, code: string, value: string) =>
  Response.json({ error: { code, message: { lang: "en", value } } }, { status });

const rowOf = (queueName: string, m: Message) => ({
  jmsMessageId: m.id,
  queueName,
  failed: m.failed ?? false,
  mplId: m.mplId ?? "AGmpl",
  createdAt: String(m.createdAt ?? NOW - HOUR),
  retryCount: m.failed ? "3" : "0",
  nextRetry: m.failed ? String(NOW + HOUR) : "0",
  overdueAt: String(NOW + 48 * HOUR),
  expirationDate: String(NOW + 720 * HOUR),
  sender: m.sender ?? "shop",
  receiver: "erp",
  messageType: "ORDERS",
  applicationId: "4711",
  correlationId: m.correlationId ?? "AGcorr",
});

/** The queues of a tenant; what a request asks for beyond SAP's definition is ignored or refused as SAP does it. */
function tenant(queues: Record<string, Message[]>) {
  const requests: Array<{ method: string; url: URL; body: Record<string, unknown> }> = [];
  const matching = (queue: string, wanted: Record<string, unknown>) =>
    (queues[queue] ?? []).filter((m) => {
      const row = rowOf(queue, m) as Record<string, unknown>;
      const created = Number(row["createdAt"]);
      const ids = wanted["jmsMessageIds"] as string[] | undefined;
      return (
        (!ids || ids.includes(m.id)) &&
        (!wanted["createdAfter"] || created > Number(wanted["createdAfter"])) &&
        (!wanted["createdBefore"] || created < Number(wanted["createdBefore"])) &&
        ["jmsMessageId", "correlationId", "mplId", "sender", "receiver", "messageType", "applicationId"].every(
          (name) => !wanted[name] || row[name] === wanted[name],
        )
      );
    });
  const answer = (method: string, url: URL, body: Record<string, unknown>): Response => {
    const path = decodeURIComponent(url.pathname);
    const query = Object.fromEntries(url.searchParams);
    if (path.endsWith("/MessagingQueues")) {
      return json({
        results: Object.entries(queues).map(([queueName, messages]) => ({
          queueName,
          numberOfMessages: String(messages.length),
          active: true,
          exclusive: false,
        })),
      });
    }
    const [, list] = /MessagingQueues\('([^']+)'\)\/MessagingMessages$/.exec(path) ?? [];
    if (list) {
      const pageSize = Number(query["pageSize"] ?? 100);
      if (query["$filter"] || pageSize < 100 || pageSize > 10_000) return refused(400, "BAD_REQUEST", "Bad request");
      return json({
        results: matching(list, query)
          .slice(0, pageSize)
          .map((m) => rowOf(list, m)),
      });
    }
    const [, queue] = /MessagingQueues\('([^']+)'\)$/.exec(path) ?? [];
    if (queue) {
      const depth = queues[queue]?.length ?? 0;
      if (method !== "DELETE") {
        return json({ queueName: queue, numberOfMessages: String(depth), active: true, exclusive: false });
      }
      if (depth > 0 && query["forceDelete"] !== "true") return refused(409, "QUEUE_NOT_EMPTY", "Queue is not empty");
      return Response.json({ operation: "DELETE", processedCount: 1 });
    }
    if (path.endsWith("/MoveMessagingMessages") || path.endsWith("/RetryMessagingMessages")) {
      const { sourceQueue, queueName = sourceQueue, targetQueue: _target, ...wanted } = body;
      const whole = Object.keys(wanted).length === 0;
      const retry = path.endsWith("/RetryMessagingMessages");
      const touched = matching(String(queueName), wanted).filter((m) => whole || !retry || m.failed);
      return Response.json({ operation: retry ? "RETRY" : "MOVE", processedCount: touched.length });
    }
    const [, id = "", of = ""] = /MessagingMessages\(jmsMessageId='([^']+)',queueName='([^']+)'\)$/.exec(path) ?? [];
    const message = queues[of]?.find((m) => m.id === id);
    if (!message) return refused(404, "MESSAGE_NOT_FOUND", "No such message");
    if (method === "DELETE") return Response.json({ operation: "DELETE", processedCount: 1 });
    return json(rowOf(of, message));
  };
  return { requests, answer };
}

let h: ConnectedHarness;
let schema: Record<string, unknown>;

beforeEach(() => void captureStderr());
afterEach(async () => {
  await h.close();
});

async function connect(
  sap: { requests: unknown[]; answer: (method: string, url: URL, body: Record<string, unknown>) => Response },
  env: Record<string, string> = {},
) {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env });
  freezeNondeterminism();
  const recorded = globalThis.fetch;
  let body: Record<string, unknown> = {};
  vi.stubGlobal("fetch", (input: string, init?: RequestInit) => {
    body = typeof init?.body === "string" && init.body.startsWith("{") ? (JSON.parse(init.body) as typeof body) : {};
    return recorded(input, init);
  });
  h.recorder.respondWith(({ method, url }) => {
    sap.requests.push({ method, url, body });
    return sap.answer(method, url, body);
  });
  schema = (await h.client.listTools()).tools.find(({ name }) => name === TOOL)?.outputSchema as typeof schema;
}

interface Structured {
  item: Record<string, unknown>;
  items: Array<Record<string, unknown>>;
  page: { truncated: boolean; returned: number; total?: number };
  basis?: { notes: string[] };
  error_code?: string;
}

async function call(args: Record<string, unknown>) {
  const result = await h.client.callTool({ name: TOOL, arguments: args });
  const structured = result.structuredContent as Structured;
  expect(problemsOf(closed(schema), structured), JSON.stringify(structured)).toBeUndefined();
  return { structured, text: textOf(result), isError: result.isError === true };
}

const three: Message[] = [
  { id: "x-hex-01", failed: true, correlationId: "AGorder1" },
  { id: "x-hex-02", failed: true, correlationId: "AGorder2" },
  { id: "x-hex-03", correlationId: "AGorder1" },
];

describe("reading queues", () => {
  it("lists the deepest queue first, with numbers instead of SAP's text", async () => {
    await connect(tenant({ quiet: [], "acme.orders": three }));
    const { structured, text } = await call({ action: "list_queues" });
    expect(structured.items).toEqual([
      {
        kind: "queue",
        number_of_messages: 3,
        active: true,
        exclusive: false,
        untrusted: { queue_name: "acme.orders" },
      },
      { kind: "queue", number_of_messages: 0, active: true, exclusive: false, untrusted: { queue_name: "quiet" } },
    ]);
    expect(structured.page).toEqual({ truncated: false, returned: 2, total: 2 });
    expect(JSON.parse(text)).toMatchObject({
      found: 2,
      complete: true,
      queues: [{ queueName: "acme.orders", numberOfMessages: 3 }, { queueName: "quiet" }],
    });
    // The depth alone could be read as a backlog that will still be processed.
    expect(structured.basis?.notes.join(" ")).toContain("waiting and failed messages together");
    expect(text).toContain("waiting and failed messages together");
  });

  it("shows one queue with the same meaning", async () => {
    await connect(tenant({ "acme.orders": three }));
    const { structured } = await call({ action: "get_queue", queueName: "acme.orders" });
    expect(structured.item).toMatchObject({ kind: "queue", number_of_messages: 3 });
    expect(structured.basis?.notes).toHaveLength(1);
  });

  it("brings times and counters of a message into a usable form, and leaves out a time of 0", async () => {
    const sap = tenant({ "acme.orders": three });
    await connect(sap);
    const { structured, text } = await call({ action: "list_messages", queueName: "acme.orders" });
    expect(structured.items[0]).toEqual({
      kind: "message",
      jms_message_id: "x-hex-01",
      message_guid: "AGmpl",
      failed: true,
      created_at: "2025-12-31T23:00:00.000Z",
      retry_count: 3,
      next_retry_at: "2026-01-01T01:00:00.000Z",
      overdue_at: "2026-01-03T00:00:00.000Z",
      expires_at: "2026-01-31T00:00:00.000Z",
      untrusted: {
        queue_name: "acme.orders",
        correlation_id: "AGorder1",
        sender: "shop",
        receiver: "erp",
        message_type: "ORDERS",
        application_id: "4711",
      },
    });
    expect(structured.items[2]?.["next_retry_at"]).toBeUndefined();
    expect(structured.page).toEqual({ truncated: false, returned: 3, total: 3 });
    expect(JSON.parse(text)).toMatchObject({
      queueName: "acme.orders",
      returned: 3,
      complete: true,
      messages: [{ jmsMessageId: "x-hex-01", createdAt: "2025-12-31T23:00:00.000Z", retryCount: 3 }, {}, {}],
    });
  });

  it.each([
    [50, 50, false],
    [50, 51, true],
    // Exactly SAP's smallest page: a list of this length says nothing about whether it was cut.
    [100, 100, false],
    [100, 101, true],
    [500, 500, false],
    [500, 2000, true],
  ])("with top %i and %i messages in the queue says that some are missing: %s", async (top, depth, truncated) => {
    const sap = tenant({ q: Array.from({ length: depth }, (_, n) => ({ id: `x-hex-${n.toString(16)}` })) });
    await connect(sap, { MCP_MAX_RESULT_BYTES: "1000000" });
    const { structured, text } = await call({ action: "list_messages", queueName: "q", top });
    const returned = Math.min(top, depth);
    expect(structured.items).toHaveLength(returned);
    expect(structured.page).toEqual({ truncated, returned, ...(!truncated && { total: depth }) });
    expect((JSON.parse(text) as { complete: boolean }).complete).toBe(!truncated);
    expect(text.includes("holds more matching messages")).toBe(truncated);
    expect(sap.requests).toHaveLength(1);
    expect(sap.requests[0]?.url.searchParams.has("$top")).toBe(false);
  });

  it("filters with SAP's named parameters and gives it times in milliseconds", async () => {
    const sap = tenant({ q: [...three, { id: "x-hex-04", createdAt: NOW - 5 * HOUR, correlationId: "AGorder1" }] });
    await connect(sap);
    const { structured } = await call({
      action: "list_messages",
      queueName: "q",
      correlationId: "AGorder1",
      createdAfter: "2025-12-31T23:00:00+01:00",
      createdBefore: "2026-01-01T00:00:00Z",
    });
    expect(structured.items.map((item) => item["jms_message_id"])).toEqual(["x-hex-01", "x-hex-03"]);
    expect(Object.fromEntries(sap.requests[0]?.url.searchParams ?? [])).toEqual({
      correlationId: "AGorder1",
      createdAfter: String(NOW - 2 * HOUR),
      createdBefore: String(NOW),
      pageSize: "100",
    });
  });

  it("refuses a time without a zone instead of guessing one", async () => {
    const sap = tenant({ q: three });
    await connect(sap);
    const { structured, text } = await call({
      action: "list_messages",
      queueName: "q",
      createdAfter: "2025-12-31T23:00:00",
    });
    expect(structured.error_code).toBe("INVALID_REQUEST");
    expect(text).toContain("createdAfter must be an ISO 8601 time with a zone");
    expect(sap.requests).toEqual([]);
  });

  it("reads one message by both of its keys", async () => {
    const sap = tenant({ q: three });
    await connect(sap);
    const { structured, text } = await call({ action: "get_message", queueName: "q", jmsMessageId: "x-hex-02" });
    expect(structured.item).toMatchObject({ kind: "message", jms_message_id: "x-hex-02", failed: true });
    expect(JSON.parse(text)).toMatchObject({ queueName: "q", jmsMessageId: "x-hex-02" });
    expect(sap.requests[0]?.url.pathname).toMatch(/MessagingMessages\(jmsMessageId=.*,queueName=.*\)$/);
  });
});

describe("broker_status", () => {
  /** SAP's own example, with a resource above its limit. */
  const broker = {
    Key: "Broker1",
    Capacity: "2437939200",
    MaxCapacity: "9751756800",
    IsTransactedSessionsHigh: 0,
    IsConsumersHigh: 1,
    IsProducersHigh: null,
    MaxQueueNumber: "30",
    QueueNumber: "16",
    CapacityOk: "14",
    CapacityWarning: "1",
    CapacityError: "1",
  };
  const link = { __deferred: { uri: "https://cpi.example.test/api/v1/JmsBrokers('Broker1')/QueueStates" } };
  const states = {
    results: [
      { Name: "a", State: "0" },
      { Name: "b", State: 1 },
      { Name: "c", State: "2" },
      { Name: "d", State: "9" },
    ],
  };
  const sap = (extra: object) => ({ requests: [] as Array<{ url: URL }>, answer: () => json({ ...broker, ...extra }) });

  it("says how full the broker is and which limits are exceeded", async () => {
    await connect(sap({ QueueStates: link, InactiveQueues: link }));
    const { structured, text } = await call({ action: "broker_status" });
    expect(structured.item).toEqual({
      kind: "broker",
      capacity: 2_437_939_200,
      max_capacity: 9_751_756_800,
      used_percent: 25,
      queues: 16,
      max_queues: 30,
      queues_ok: 14,
      queues_warning: 1,
      queues_critical: 1,
      transactions_exceeded: false,
      consumers_exceeded: true,
    });
    // A link that SAP sends in place of rows is no list of queues.
    expect(JSON.parse(text)).not.toHaveProperty("queueStates");
    expect(text).not.toContain("__deferred");
  });

  it("adds the state of each queue, or the stopped ones, on request", async () => {
    const answers = sap({ QueueStates: states, InactiveQueues: { results: [{ Name: "stopped" }] } });
    await connect(answers);
    const { structured } = await call({ action: "broker_status", expand: "QueueStates" });
    expect(structured.item["queue_states"]).toEqual([
      { state: "ok", untrusted: { queue_name: "a" } },
      { state: "warning", untrusted: { queue_name: "b" } },
      { state: "critical", untrusted: { queue_name: "c" } },
      { untrusted: { queue_name: "d" } },
    ]);
    expect(structured.item["inactive_queues"]).toEqual([{ untrusted: { queue_name: "stopped" } }]);
    expect(answers.requests[0]?.url.searchParams.get("$expand")).toBe("QueueStates");
  });
});

describe("moving and retrying (ADR 0018)", () => {
  const MOVE = { action: "move_messages", sourceQueue: "q", targetQueue: "aside" };
  const RETRY = { action: "retry_messages", queueName: "q" };
  const ACTIONS = [
    ["move_messages", MOVE],
    ["retry_messages", RETRY],
  ] as const;

  it.each(ACTIONS)("%s without a selection is refused, and nothing is sent", async (_name, args) => {
    const sap = tenant({ q: three });
    await connect(sap);
    for (const selection of [
      {},
      { allMessages: false },
      { correlationId: "" },
      { correlationId: "  " },
      { mplId: "" },
      { jmsMessageId: "" },
      { messageIds: [] },
      { messageIds: [" "] },
      // A name this tool doesn't have must not turn one message into all of them.
      { correlationID: "AGorder1" },
    ]) {
      const { structured } = await call({ ...args, ...selection });
      expect(structured.error_code, JSON.stringify(selection)).toBe("INVALID_REQUEST");
    }
    expect(h.recorder.calls).toEqual([]);
  });

  it.each(ACTIONS)("%s takes one way to select, because SAP doesn't combine them", async (_name, args) => {
    await connect(tenant({ q: three }));
    for (const selection of [
      { jmsMessageId: "x-hex-01", correlationId: "AGorder1" },
      { messageIds: ["x-hex-01"], allMessages: true },
      { sender: "shop", allMessages: true },
    ]) {
      const { structured, text } = await call({ ...args, ...selection });
      expect(structured.error_code, JSON.stringify(selection)).toBe("INVALID_REQUEST");
      expect(text).toContain("in one way only");
    }
    expect(h.recorder.calls).toEqual([]);
  });

  it.each([
    [{ jmsMessageId: "x-hex-01" }, { jmsMessageId: "x-hex-01" }, 1],
    [
      { jmsMessageId: "x-hex-01", messageIds: ["x-hex-01", "x-hex-02"] },
      { jmsMessageIds: ["x-hex-01", "x-hex-02"] },
      2,
    ],
    [{ correlationId: "AGorder1" }, { correlationId: "AGorder1" }, 1],
    [{ createdBefore: "2025-12-31T23:30:00Z" }, { createdBefore: String(NOW - HOUR / 2) }, 2],
    [{ allMessages: true }, {}, 3],
  ])("retries what %j names", async (selection, sent, processed) => {
    const sap = tenant({ q: three });
    await connect(sap);
    const { structured, text } = await call({ ...RETRY, ...selection });
    const [{ method, url, body } = { method: "", url: undefined, body: {} }] = sap.requests;
    expect([method, url?.pathname, body]).toEqual([
      "POST",
      "/api/v1/RetryMessagingMessages",
      { queueName: "q", ...sent },
    ]);
    expect(structured.item).toEqual({
      kind: "change",
      action: "retry_messages",
      processed,
      untrusted: { queue_name: "q" },
    });
    expect(JSON.parse(text)).toMatchObject({ success: true, action: "retry_messages", queueName: "q", processed });
    // SAP gives the depth of the queue for a whole queue, and not the number of retried messages.
    expect(text.includes("number of messages in it before the call")).toBe("allMessages" in selection);
  });

  it("says why nothing was retried", async () => {
    await connect(tenant({ q: three }));
    const { structured } = await call({ ...RETRY, jmsMessageId: "x-hex-03" });
    expect(structured.item["processed"]).toBe(0);
    expect(structured.basis?.notes).toEqual(["SAP found no message to retry. It retries failed messages only."]);
  });

  it("moves from one queue to another, and needs both", async () => {
    const sap = tenant({ q: three });
    await connect(sap);
    const { structured } = await call({ ...MOVE, mplId: "AGmpl" });
    expect(sap.requests[0]?.body).toEqual({ sourceQueue: "q", targetQueue: "aside", mplId: "AGmpl" });
    expect(structured.item).toMatchObject({
      action: "move_messages",
      processed: 3,
      untrusted: { queue_name: "q", target_queue_name: "aside" },
    });
    const missing = await call({ action: "move_messages", sourceQueue: "q", allMessages: true });
    expect(missing.text).toContain("targetQueue");
    expect(sap.requests).toHaveLength(1);
  });

  it("is a change that isn't sent again on its own, and says so", async () => {
    await connect({ requests: [], answer: () => refused(503, "BUSY", "Service unavailable") });
    const { structured } = await call({ ...RETRY, allMessages: true });
    expect(structured).toMatchObject({ error_code: "UPSTREAM_UNAVAILABLE", retryable: false });
    expect(h.recorder.calls.filter(({ kind }) => kind === "api")).toHaveLength(1);
  });
});

describe("deleting", () => {
  it("leaves it to SAP to refuse a queue that isn't empty, unless the caller forces it", async () => {
    const sap = tenant({ q: three });
    await connect(sap);
    const refusal = await call({ action: "delete_queue", queueName: "q" });
    expect(refusal.isError).toBe(true);
    expect(refusal.text).toContain("Queue is not empty");
    const { structured } = await call({ action: "delete_queue", queueName: "q", forceDelete: true });
    expect(structured.item).toEqual({
      kind: "change",
      action: "delete_queue",
      processed: 1,
      untrusted: { queue_name: "q" },
    });
    expect(sap.requests.map(({ url }) => url.search)).toEqual(["", "?forceDelete=true"]);
  });

  it("deletes one message", async () => {
    const sap = tenant({ q: three });
    await connect(sap);
    const { structured } = await call({ action: "delete_message", queueName: "q", jmsMessageId: "x-hex-01" });
    expect(structured.item).toMatchObject({ action: "delete_message", processed: 1 });
    expect(sap.requests.map(({ method }) => method)).toEqual(["DELETE"]);
  });
});

describe("get_message_payload", () => {
  const READ = { action: "get_message_payload", queueName: "q", jmsMessageId: "x-hex-01" };
  const content = (body: string | Uint8Array<ArrayBuffer>, type: string) => ({
    requests: [],
    answer: () => new Response(body, { headers: { "content-type": type } }),
  });

  it("returns text as it is", async () => {
    await connect(content("<order>4711</order>", "application/xml"));
    const { structured, text } = await call(READ);
    expect(structured.item).toMatchObject({
      kind: "payload",
      size_bytes: 19,
      untrusted: { content_type: "application/xml", content: "<order>4711</order>" },
    });
    expect(JSON.parse(text)).toMatchObject({ sizeBytes: 19, content: "<order>4711</order>" });
  });

  it("masks secrets in a JSON document, whatever content type SAP gives it", async () => {
    await connect(content('{"order":"4711","password":"hunter2"}', "application/octet-stream"));
    const { structured, text } = await call(READ);
    expect(structured.item["untrusted"]).toMatchObject({ content: { order: "4711", password: "[REDACTED]" } });
    expect(text + JSON.stringify(structured)).not.toContain("hunter2");
  });

  it("doesn't show an archive as text", async () => {
    await connect(content(new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0xff]), "application/zip"));
    const { structured, text } = await call(READ);
    expect(structured.item).toMatchObject({ size_bytes: 7, untrusted: { content_type: "application/zip" } });
    expect(Object.keys(structured.item["untrusted"] as object)).toEqual(["content_type"]);
    expect(text).toContain("The content isn't text");
  });

  it("isn't offered without payload access, and the rest of the tool is", async () => {
    await connect(tenant({ q: three }), { MCP_ALLOW_PAYLOAD_ACCESS: "false" });
    const { inputSchema } = (await h.client.listTools()).tools.find(({ name }) => name === TOOL) ?? {};
    const actions = (inputSchema?.properties?.["action"] as { enum: string[] }).enum;
    expect(actions).toContain("list_messages");
    expect(actions).not.toContain("get_message_payload");
  });
});

describe("answers of an unexpected form", () => {
  it.each([null, {}, { results: [null, 7, "x"] }, { queueName: 7, numberOfMessages: "many", active: "yes" }])(
    "%j never breaks the declared schema",
    async (d) => {
      await connect({ requests: [], answer: () => json(d) });
      for (const args of [
        { action: "broker_status", expand: "QueueStates" },
        { action: "list_queues" },
        { action: "get_queue", queueName: "q" },
        { action: "list_messages", queueName: "q" },
        { action: "get_message", queueName: "q", jmsMessageId: "x-hex-01" },
        { action: "delete_message", queueName: "q", jmsMessageId: "x-hex-01" },
        { action: "retry_messages", queueName: "q", allMessages: true },
      ]) {
        expect((await call(args)).isError, JSON.stringify(args)).toBe(false);
      }
    },
  );
});
