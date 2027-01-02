/**
 * src/domains/CloudIntegration/tools/diagnostics-support.ts
 *
 * Shared helpers of the diagnostic tools: date parsing, short result shapes, message lists without
 * the context-window cut, and message counts.
 */

import { SapApiError, type SapClient } from "../../../core/apiClient.js";
import { ToolInputError } from "../../../core/errors.js";
import { readCollection, type Collection } from "../../../core/odata-pages.js";
import { isPlainTime } from "../../../core/point-in-time.js";
import { truncateText } from "../../../core/redaction.js";
import {
  assertFits,
  headerOption,
  matchingNothing,
  notApplied,
  withFilter,
  type MessageFilter,
} from "./message-filter.js";

export const MPL = "/api/v1/MessageProcessingLogs";
/** Statuses a search can be narrowed to. */
export const MPL_FILTER_STATUSES = [
  "COMPLETED",
  "FAILED",
  "RETRY",
  "ESCALATED",
  "PROCESSING",
  "CANCELLED",
  "DISCARDED",
  "ABANDONED",
] as const;
/** Statuses SAP gives a message after an error, the final one first. */
export const MPL_ERROR_STATUSES = ["FAILED", "ESCALATED", "RETRY"] as const;
export const MPL_SELECT = [
  "MessageGuid",
  "CorrelationId",
  "ApplicationMessageId",
  "ApplicationMessageType",
  "IntegrationFlowName",
  "IntegrationArtifact",
  "Status",
  "CustomStatus",
  "LogLevel",
  "LogStart",
  "LogEnd",
  "Sender",
  "Receiver",
].join(",");

/**
 * `$count` and `$value` answer as plain text; an OData service may refuse them (406) when the
 * request accepts JSON only.
 */
export const TEXT_ACCEPT = { Accept: "text/plain, application/json;q=0.9, */*;q=0.5" };

export interface MplRecord {
  MessageGuid?: string | null;
  CorrelationId?: string | null;
  /** Only from a list that asks for it. */
  PredecessorMessageGuid?: string | null;
  ApplicationMessageId?: string | null;
  ApplicationMessageType?: string | null;
  IntegrationFlowName?: string | null;
  IntegrationArtifact?: { Id?: string | null; Name?: string | null; PackageId?: string | null } | null;
  Status?: string | null;
  CustomStatus?: string | null;
  LogLevel?: string | null;
  LogStart?: unknown;
  LogEnd?: unknown;
  Sender?: string | null;
  Receiver?: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function parseTime(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || value.length === 0) return Number.NaN;
  const legacy = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(value);
  if (legacy) return Number(legacy[1]);
  if (/^-?\d+$/.test(value)) return Number(value);
  return Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`);
}

/**
 * Epoch milliseconds from `/Date(1522069440003)/`, a number, or an ISO string (UTC when it names no
 * zone); undefined for anything that is no time, or none that can be shown.
 */
export function epochMs(value: unknown): number | undefined {
  const ms = parseTime(value);
  return isPlainTime(ms) ? ms : undefined;
}

export const iso = (ms: number | undefined): string | undefined =>
  ms === undefined ? undefined : new Date(ms).toISOString();

/** Copy without undefined, null and empty-string entries, so results stay short. */
export function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== ""),
  ) as Partial<T>;
}

/** Free text from SAP on one line, with query strings masked: they can carry credentials. */
export function maskQueries(text: string): string {
  return text
    .replace(/\?[^\s"'<>]*/g, "?…")
    .replace(/\s+/g, " ")
    .trim();
}

/** Masks and shortens a line of a log. */
export function shorten(text: string, max: number): string {
  return truncateText(maskQueries(text), max);
}

/** Shown for a message whose integration flow SAP doesn't name. */
export const UNKNOWN_FLOW = "(unknown)";

export function flowOf(m: MplRecord): string {
  return m.IntegrationArtifact?.Id ?? m.IntegrationFlowName ?? UNKNOWN_FLOW;
}

/** For the structured form, which leaves out what SAP doesn't name. */
export const flowName = (flow: unknown) => (flow === UNKNOWN_FLOW ? undefined : flow);

export function summarizeMessage(m: MplRecord) {
  const start = epochMs(m.LogStart);
  const end = epochMs(m.LogEnd);
  return compact({
    messageGuid: m.MessageGuid,
    integrationFlow: flowOf(m),
    status: m.Status,
    customStatus: m.CustomStatus && m.CustomStatus !== m.Status ? m.CustomStatus : undefined,
    start: iso(start),
    end: iso(end),
    durationMs: start !== undefined && end !== undefined ? end - start : undefined,
    applicationMessageId: m.ApplicationMessageId,
    applicationMessageType: m.ApplicationMessageType,
    correlationId: m.CorrelationId,
    sender: m.Sender,
    receiver: m.Receiver,
  });
}

/** When a message ended; for one without an end, when it started. */
export const endOf = (m: MplRecord | undefined) => epochMs(m?.LogEnd) ?? epochMs(m?.LogStart);
export const newestFirst = (a: MplRecord, b: MplRecord) => (endOf(b) ?? 0) - (endOf(a) ?? 0);
const startOf = (m: MplRecord) => epochMs(m.LogStart) ?? Number.MAX_SAFE_INTEGER;
/** By their start; one without it comes last. */
export const earliestFirst = (a: MplRecord, b: MplRecord) => startOf(a) - startOf(b);

const AT_ONCE = 5;

/** Runs `read` for each item, a few at a time: SAP limits the requests of a tenant. */
export async function fewAtOnce<T, R>(items: readonly T[], read: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += AT_ONCE) {
    results.push(...(await Promise.all(items.slice(start, start + AT_ONCE).map(read))));
  }
  return results;
}

/** The messages that SAP is asked for. */
export interface MessageScope {
  /** SAP's `$filter`, with the clauses of `only`. */
  readonly filter?: string | undefined;
  /** The messages of one interface. Its custom header isn't part of `$filter`. */
  readonly only?: MessageFilter | undefined;
}

export type MessageOrder = "LogEnd desc" | "LogEnd" | "LogStart desc" | "LogStart";

/**
 * The latest messages that match, up to `max` (at most 1,000, which is all that SAP returns at once), and the
 * number that SAP gives with them. See `findMessages` for what that is worth.
 */
export async function latestMessages(
  client: SapClient,
  { filter, only }: MessageScope,
  max: number,
  order: MessageOrder = "LogEnd desc",
  skip?: number,
): Promise<Collection<MplRecord>> {
  const query = {
    $filter: filter,
    ...headerOption(only),
    $orderby: order,
    $top: max,
    $skip: skip,
    $inlinecount: "allpages",
    $select: MPL_SELECT,
  };
  const found = await withFilter(only, readCollection<MplRecord>(client, MPL, query));
  assertFits(found.items, only);
  return found;
}

/**
 * Fails unless SAP filters its lists, and the number that comes with them, by the custom header of the scope. SAP's
 * definition doesn't list that option, so a tenant might ignore it without a word. Asked after a list that isn't
 * empty: where the option is ignored, the messages of that list come again.
 */
export async function assertHeaderApplies(client: SapClient, { filter, only }: MessageScope): Promise<void> {
  if (!only?.customHeader) return;
  const { items, total = 0 } = await latestMessages(client, { filter, only: matchingNothing(only) }, 1);
  if (items.length > 0 || total > 0) {
    throw notApplied("it returned messages for a custom header value that no message has");
  }
}

/**
 * Number of messages that match, but not for a scope with a custom header: SAP documents that option for lists alone.
 * Anything but a number is an error: taken as 0 it would read as "nothing failed".
 */
export async function countMessages(client: SapClient, { filter, only }: MessageScope): Promise<number> {
  const res = await withFilter(only, client.get<unknown>(`${MPL}/$count`, { $filter: filter }, TEXT_ACCEPT));
  const text = String(res.data).trim();
  if (!/^\d+$/.test(text)) {
    throw new SapApiError({
      message: "SAP answered a count of messages with something else than a number",
      status: res.status,
      statusText: res.statusText,
      url: res.url ?? `${MPL}/$count`,
      method: "GET",
      code: "UPSTREAM_INVALID_RESPONSE",
    });
  }
  return Number(text);
}

/** For an answer of SAP that no result can be made of. */
export const unusable = (message: string) => new ToolInputError(message, "UPSTREAM_INVALID_RESPONSE");

/** True when a resource or a whole API does not exist on the tenant: SAP says so, or its definition does. */
export function isMissing(err: unknown): boolean {
  if (err instanceof ToolInputError) return err.code === "NOT_AVAILABLE";
  return err instanceof SapApiError && (err.status === 404 || err.status === 501);
}
