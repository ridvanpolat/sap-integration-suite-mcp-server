/**
 * src/domains/CloudIntegration/tools/diagnostics-support.ts
 *
 * Shared helpers of the diagnostic tools: date parsing, short result shapes, message lists without
 * the context-window cut, and message counts.
 */

import { SapApiError, type SapClient } from "../../../core/apiClient.js";
import { ToolInputError } from "../../../core/errors.js";
import { readCollection, type Collection } from "../../../core/odata-pages.js";
import { truncateText } from "../../../core/redaction.js";
import { isPlainTime } from "./time-window.js";

export const MPL = "/api/v1/MessageProcessingLogs";
/** Statuses counted one by one in a health report; any other status is reported as `other`. */
export const MPL_STATUSES = ["COMPLETED", "FAILED", "RETRY", "ESCALATED", "PROCESSING"] as const;
/** Statuses a search can be narrowed to. */
export const MPL_FILTER_STATUSES = [...MPL_STATUSES, "CANCELLED", "DISCARDED", "ABANDONED"] as const;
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

const MESSAGES_PER_REQUEST = 100;

/** The latest messages that match, newest first. `complete` is false when SAP has more than were read. */
export async function latestMessages(
  client: SapClient,
  filter: string | undefined,
  max: number,
): Promise<Collection<MplRecord>> {
  const items: MplRecord[] = [];
  let total: number | undefined;
  let complete: boolean;
  do {
    const asked = Math.min(MESSAGES_PER_REQUEST, max - items.length);
    const page = await readCollection<MplRecord>(client, MPL, {
      $filter: filter,
      $orderby: "LogEnd desc",
      $top: asked,
      $skip: items.length > 0 ? items.length : undefined,
      $inlinecount: items.length === 0 ? "allpages" : undefined,
      $select: MPL_SELECT,
    });
    total ??= page.total;
    items.push(...page.items);
    complete = page.complete && (total === undefined ? page.items.length < asked : items.length >= total);
    if (page.items.length < asked) break;
  } while (!complete && items.length < max);
  return { items, total, complete };
}

/** Number of messages that match. Anything but a number is an error: taken as 0 it would read as "nothing failed". */
export async function countMessages(client: SapClient, filter: string | undefined): Promise<number> {
  const res = await client.get<unknown>(`${MPL}/$count`, { $filter: filter }, TEXT_ACCEPT);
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

/** True when a resource or a whole API does not exist on the tenant: SAP says so, or its definition does. */
export function isMissing(err: unknown): boolean {
  if (err instanceof ToolInputError) return err.code === "NOT_AVAILABLE";
  return err instanceof SapApiError && (err.status === 404 || err.status === 501);
}
