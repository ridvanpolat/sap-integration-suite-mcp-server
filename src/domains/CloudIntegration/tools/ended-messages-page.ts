/**
 * src/domains/CloudIntegration/tools/ended-messages-page.ts
 *
 * The messages of a time span in the order of their end and then of their GUID, page by page, so that none is missed
 * (docs/adr/0026). SAP sorts them by the end alone, returns up to 1,000 at once, and compares ends with whole seconds.
 * So a second is the unit here: a page of SAP's list is good up to its last second, which can go on in the next one.
 *
 *   specs/CloudIntegration/MessageProcessingLogs.yaml
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md
 */

import { z } from "zod";
import type { SapClient } from "../../../core/apiClient.js";
import { ToolInputError } from "../../../core/errors.js";
import type { QueryParams } from "../../../core/http/url.js";
import { readCollection } from "../../../core/odata-pages.js";
import { odataAnd, odataDateCompare } from "../../../core/odata.js";
import { sapGuid } from "../../../core/results.js";
import { MPL, epochMs, iso, type MplRecord } from "./diagnostics-support.js";
import { HOUR_MS, isPlainTime, pointInTime } from "./time-window.js";

/** What SAP returns at once. */
const SAP_PAGE = 1000;
/** Pages of SAP's list that are read of a single second, so up to 5,000 messages. */
const PAGES_PER_SECOND = 5;
const SECOND_MS = 1000;
/** How far back the list ends when the caller names no end. SAP doesn't say how soon it logs a message. */
export const SETTLING_MS = 5 * 60 * SECOND_MS;

const FIELDS = [
  "MessageGuid",
  "CorrelationId",
  "ApplicationMessageId",
  "IntegrationFlowName",
  "IntegrationArtifact",
  "Status",
  "CustomStatus",
  "LogLevel",
  "LogStart",
  "LogEnd",
];
const HEADERS = "CustomHeaderProperties";

const startOfSecond = (ms: number) => Math.floor(ms / SECOND_MS) * SECOND_MS;

/** From one instant up to another, which isn't part of it. Both in milliseconds. */
export interface Span {
  readonly from: number;
  readonly to: number;
}

/** Where a page starts: with a second, or within it after a message. */
export interface Position {
  readonly second: number;
  readonly after?: { readonly end: number; readonly guid: string };
}

export interface ListedRecord extends MplRecord {
  readonly CustomHeaderProperties?: unknown;
}

export interface EndedMessage {
  readonly end: number;
  readonly guid: string;
  readonly record: ListedRecord;
}

/** Messages in their order, and the time up to which these are all. */
export interface Stretch {
  readonly messages: readonly EndedMessage[];
  readonly until: number;
}

// ---------------------------------------------------------------------------
// Time span and cursor
// ---------------------------------------------------------------------------

/** The span that the arguments name. It ends no later than now, because whoever goes on from its end would miss some. */
export function spanOf(args: { from?: string; to?: string; sinceHours: number }, now: number): Span {
  const from = pointInTime("from", args.from)?.getTime();
  const end = pointInTime("to", args.to)?.getTime();
  const settled = startOfSecond(now - SETTLING_MS);
  // Without `to` a run can come so soon after the last one that there is nothing to read yet.
  const to = end === undefined ? Math.max(settled, Math.min(from ?? settled, now)) : Math.min(end, startOfSecond(now));
  const start = from ?? to - args.sinceHours * HOUR_MS;
  if (start > to || (start === to && end !== undefined)) {
    throw new ToolInputError("from must be earlier than to, and not in the future");
  }
  return { from: start, to };
}

/** A list, and where its next page starts. */
export interface Place {
  readonly span: Span;
  readonly at: Position;
}

export const startOf = (span: Span): Place => ({ span, at: { second: startOfSecond(span.from) } });

const time = z.int().refine(isPlainTime);
const cursorSchema = z.union([
  z.tuple([z.literal(1), time, time, time]),
  z.tuple([z.literal(1), time, time, time, time, z.string().refine((guid) => sapGuid(guid) !== undefined)]),
]);

/** It holds the span as well, so every page of a list is about the same one. */
export function cursorFor({ from, to }: Span, { second, after }: Position): string {
  const parts = [1, from, to, second, ...(after ? [after.end, after.guid] : [])];
  return Buffer.from(JSON.stringify(parts), "utf8").toString("base64url");
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function fromCursor(cursor: string, now: number): Place {
  const { data } = cursorSchema.safeParse(parsedJson(Buffer.from(cursor, "base64url").toString("utf8")));
  if (data) {
    const [, from, to, second, end, guid] = data;
    const isWithin = second === startOfSecond(second) && second >= startOfSecond(from) && second < to;
    // The clocks of two instances of this server can differ a little.
    if (isWithin && to <= now + SETTLING_MS && (end === undefined || startOfSecond(end) === second)) {
      const after = end !== undefined && guid !== undefined ? { end, guid } : undefined;
      return { span: { from, to }, at: { second, ...(after && { after }) } };
    }
  }
  throw new ToolInputError("cursor must be one that this tool returned. Start again without it");
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** For an answer of SAP that no complete list can be made of. */
export const unusable = (message: string) => new ToolInputError(message, "UPSTREAM_INVALID_RESPONSE");

const queryFor = (from: number, to: number, withHeaders: boolean): QueryParams => ({
  $filter: odataAnd(odataDateCompare("LogEnd", "ge", new Date(from)), odataDateCompare("LogEnd", "lt", new Date(to))),
  $orderby: "LogEnd",
  $select: [...FIELDS, ...(withHeaders ? [HEADERS] : [])].join(","),
  ...(withHeaders && { $expand: HEADERS }),
});

/** By the end, then by the GUID, whatever the language of the machine. */
function byEndAndGuid(a: Pick<EndedMessage, "end" | "guid">, b: Pick<EndedMessage, "end" | "guid">): number {
  if (a.end !== b.end) return a.end - b.end;
  return a.guid === b.guid ? 0 : a.guid < b.guid ? -1 : 1;
}

/** The entries with an end, each message once. One without an end is still in process, and comes when it has ended. */
function endedMessages(records: ReadonlyArray<ListedRecord | null>): EndedMessage[] {
  const byGuid = new Map<string, EndedMessage>();
  for (const record of records) {
    const end = epochMs(record?.LogEnd);
    if (!record || end === undefined) continue;
    const guid = sapGuid(record.MessageGuid);
    if (guid === undefined) throw unusable("SAP's list has a message without a GUID.");
    byGuid.set(guid, { end, guid, record });
  }
  return [...byGuid.values()];
}

/** The second of the last entry of a list that starts at `first`. Whatever ended before that second is in the list. */
function lastSecondOf(records: ReadonlyArray<ListedRecord | null>, first: number): number {
  let last: number | undefined;
  for (const record of records) {
    const end = epochMs(record?.LogEnd);
    if (end === undefined) continue;
    const second = startOfSecond(end);
    if (second < (last ?? first)) {
      throw unusable("SAP's list isn't in the order that was asked for, so a page of it could miss messages.");
    }
    last = second;
  }
  if (last === undefined) throw unusable("SAP's list has only messages without an end, which weren't asked for.");
  return last;
}

export interface Reading {
  readonly client: SapClient;
  readonly span: Span;
  /** Messages that a page takes. */
  readonly top: number;
  readonly withHeaders: boolean;
}

/** One second, whole: it has more messages than a page takes, and nothing says in which order SAP lists them. */
async function readSecond({ client, withHeaders }: Reading, second: number): Promise<EndedMessage[]> {
  const next = second + SECOND_MS;
  const query = { ...queryFor(second, next, withHeaders), $inlinecount: "allpages" };
  const {
    items,
    total = 0,
    complete,
  } = await readCollection<ListedRecord | null>(client, MPL, query, PAGES_PER_SECOND);
  if (!complete) {
    throw new ToolInputError(
      `More than ${items.length} messages ended in the second from ${iso(second)}, and this tool reads no more of one second. To go on without them, start again with from=${iso(next)}`,
      "PAYLOAD_TOO_LARGE",
    );
  }
  const messages = endedMessages(items);
  // A message that comes twice took the place of another one.
  const expected = Math.max(total, items.length);
  if (messages.length < expected) {
    const missing = `Of ${expected} messages that ended in the second from ${iso(second)}, SAP listed ${messages.length}.`;
    throw unusable(`${missing} Send the call again. If that doesn't help, start again with from=${iso(next)}`);
  }
  return messages;
}

/**
 * Reads what follows on a position: enough for a page, if there is that much. If SAP's list is cut, its last second is
 * left for the next page, or read whole when nothing comes before it.
 */
export async function readStretch(reading: Reading, { second, after }: Position): Promise<Stretch> {
  const { client, span, top, withHeaders } = reading;
  const start = Math.max(second, span.from);
  const inOrder = (messages: readonly EndedMessage[], until: number): Stretch => ({
    messages: messages
      .filter((message) => message.end >= start && message.end < until)
      .filter((message) => !after || byEndAndGuid(message, after) > 0)
      .sort(byEndAndGuid),
    until,
  });
  let alone = second;
  if (!after) {
    // One more than the page takes shows whether there are more.
    const wanted = Math.min(top + 1, SAP_PAGE);
    const limit = Math.ceil(span.to / SECOND_MS) * SECOND_MS;
    const query = { ...queryFor(second, limit, withHeaders), $top: wanted };
    const { items, complete } = await readCollection<ListedRecord | null>(client, MPL, query, 1);
    if (complete && items.length < wanted) return inOrder(endedMessages(items), span.to);
    alone = lastSecondOf(items, second);
    const before = inOrder(endedMessages(items), Math.min(alone, span.to));
    if (before.messages.length > 0) return before;
  }
  return inOrder(await readSecond(reading, alone), Math.min(alone + SECOND_MS, span.to));
}

/** The first messages of a stretch, up to `most`, and where the next page starts; undefined at the end of the span. */
export function cutPage({ messages, until }: Stretch, { to }: Span, most: number) {
  const following = messages[most];
  if (!following) return { messages, next: until < to ? { second: until } : undefined };
  const second = startOfSecond(following.end);
  const whole = messages.slice(0, most).filter(({ end }) => end < second);
  if (whole.length > 0) return { messages: whole, next: { second } };
  // The first second alone is longer than the page.
  const page = messages.slice(0, most);
  const { end = second, guid = "" } = page.at(-1) ?? {};
  return { messages: page, next: { second, after: { end, guid } } };
}
