/**
 * src/domains/CloudIntegration/tools/diagnostics-support.ts
 *
 * Shared helpers of the diagnostic tools: date parsing, short result shapes, collection pages
 * without the context-window cut, and message counts.
 */

import { z } from "zod";
import { SapApiError, unwrapODataResponse, type SapClient } from "../../../core/apiClient.js";
import { odataKey } from "../../../core/odata.js";
import { truncateText } from "../../../core/redaction.js";

export const MPL = "/api/v1/MessageProcessingLogs";
/** Statuses counted one by one in a health report; any other status is reported as `other`. */
export const MPL_STATUSES = ["COMPLETED", "FAILED", "RETRY", "ESCALATED", "PROCESSING"] as const;
/** Statuses a search can be narrowed to. */
export const MPL_FILTER_STATUSES = [...MPL_STATUSES, "CANCELLED", "DISCARDED", "ABANDONED"] as const;
export const MPL_SELECT = [
  "MessageGuid",
  "CorrelationId",
  "ApplicationMessageId",
  "ApplicationMessageType",
  "IntegrationFlowName",
  "IntegrationArtifact",
  "Status",
  "CustomStatus",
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

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;
export const ERROR_TEXT_CHARS = 400;

export interface MplRecord {
  MessageGuid?: string | null;
  CorrelationId?: string | null;
  ApplicationMessageId?: string | null;
  ApplicationMessageType?: string | null;
  IntegrationFlowName?: string | null;
  IntegrationArtifact?: { Id?: string | null; Name?: string | null; PackageId?: string | null } | null;
  Status?: string | null;
  CustomStatus?: string | null;
  LogStart?: unknown;
  LogEnd?: unknown;
  Sender?: string | null;
  Receiver?: string | null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Epoch milliseconds from `/Date(1522069440003)/`, a number, or an ISO string (UTC when it names no zone). */
export function epochMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value !== "string" || value.length === 0) return undefined;
  const legacy = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/.exec(value);
  if (legacy) return Number(legacy[1]);
  if (/^-?\d+$/.test(value)) return Number(value);
  const parsed = Date.parse(/(Z|[+-]\d{2}:?\d{2})$/.test(value) ? value : `${value}Z`);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export const iso = (ms: number | undefined): string | undefined =>
  ms === undefined ? undefined : new Date(ms).toISOString();

/** Copy without undefined, null and empty-string entries, so results stay short. */
export function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined && v !== null && v !== ""),
  ) as Partial<T>;
}

/** Masks query strings and shortens free text from SAP (error texts, log lines). */
export function shorten(text: string, max: number): string {
  return truncateText(
    text
      .replace(/\?[^\s"'<>]*/g, "?…")
      .replace(/\s+/g, " ")
      .trim(),
    max,
  );
}

export function flowOf(m: MplRecord): string {
  return m.IntegrationArtifact?.Id ?? m.IntegrationFlowName ?? "(unknown)";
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

/** One page of a collection without the context-window cut that `client.get` applies. */
export async function fetchPage<T>(
  client: SapClient,
  path: string,
  query: Record<string, string | number | undefined>,
): Promise<{ items: T[]; total?: number }> {
  const res = await client.request<unknown>({ method: "GET", path, query, skipUnwrap: true });
  const unwrapped = unwrapODataResponse<unknown>(res.data, Number.MAX_SAFE_INTEGER);
  return { items: Array.isArray(unwrapped.data) ? (unwrapped.data as T[]) : [], total: unwrapped.totalCount };
}

export async function countMessages(client: SapClient, filter: string | undefined): Promise<number | undefined> {
  const res = await client.get<unknown>(`${MPL}/$count`, { $filter: filter }, TEXT_ACCEPT);
  const count = Number(typeof res.data === "string" ? res.data.trim() : res.data);
  return Number.isFinite(count) ? count : undefined;
}

/** True for the answers SAP gives when a resource or a whole API does not exist on the tenant. */
export function isMissing(err: unknown): boolean {
  return err instanceof SapApiError && (err.status === 404 || err.status === 501);
}

/** Shortened error text of a failed message; undefined when SAP has none. */
export async function errorText(client: SapClient, messageGuid: string): Promise<string | undefined> {
  try {
    const res = await client.get<unknown>(
      `${MPL}${odataKey(messageGuid)}/ErrorInformation/$value`,
      undefined,
      TEXT_ACCEPT,
    );
    return typeof res.data === "string" && res.data.length > 0 ? shorten(res.data, ERROR_TEXT_CHARS) : undefined;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

export const sinceHoursSchema = z
  .number()
  .int()
  .min(1)
  .max(720)
  .optional()
  .default(24)
  .describe("Look-back window in hours (1-720, defaults to 24)");
