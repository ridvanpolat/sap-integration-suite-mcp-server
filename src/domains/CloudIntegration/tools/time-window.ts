/**
 * src/domains/CloudIntegration/tools/time-window.ts
 *
 * The time window of the message tools: the last n hours, or two points in time. SAP reads time
 * literals as UTC and can't interpret a zone in them, so the zone of the caller is applied here
 * (https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md).
 */

import { z } from "zod";
import { ToolInputError } from "../../../core/errors.js";
import { odataAnd, odataDateCompare } from "../../../core/odata.js";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

export const sinceHoursSchema = z
  .number()
  .int()
  .min(1)
  .max(720)
  .optional()
  .default(24)
  .describe("Look-back window in hours (1-720, defaults to 24)");

export const fromSchema = z
  .string()
  .max(40)
  .optional()
  .describe("Start of the time window, ISO 8601 with a zone, e.g. 2026-12-24T08:00:00Z or 2026-12-24T09:00:00+01:00");

export const toSchema = z
  .string()
  .max(40)
  .optional()
  .describe("End of the time window (exclusive), ISO 8601 with a zone; now when omitted");

export interface TimeWindow {
  /** Undefined without a lower limit. */
  readonly from?: Date;
  readonly to: Date;
  /** Clause on the start of a message; undefined without a limit. */
  readonly filter?: string;
}

const FIRST_MS = Date.parse("0000-01-01T00:00:00Z");
const LAST_MS = Date.parse("9999-12-31T23:59:59.999Z");

/** True for an instant whose year has four digits. Others can't be written as a common ISO 8601 time. */
export const isPlainTime = (ms: number): boolean => ms >= FIRST_MS && ms <= LAST_MS;

/** The instant that the argument `name` gives; refuses a time without a zone. */
export function pointInTime(name: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const ms = ZONED_TIME.test(value) ? Date.parse(value) : Number.NaN;
  if (!isPlainTime(ms)) {
    throw new ToolInputError(`${name} must be an ISO 8601 time with a zone, for example 2026-12-24T08:00:00Z`);
  }
  return new Date(ms);
}

interface WindowArgs {
  readonly from?: string;
  readonly to?: string;
  readonly sinceHours?: number;
}

/** `from` takes the place of `sinceHours`; without it the hours, which are at least one, count back from `to`. */
export function timeWindow(args: WindowArgs & { sinceHours: number }): TimeWindow & { readonly from: Date };
export function timeWindow(args: WindowArgs): TimeWindow;
export function timeWindow(args: WindowArgs): TimeWindow {
  const end = pointInTime("to", args.to);
  const to = end ?? new Date();
  const from =
    pointInTime("from", args.from) ??
    (args.sinceHours ? new Date(to.getTime() - args.sinceHours * HOUR_MS) : undefined);
  if (from && from >= to) throw new ToolInputError("from must be earlier than to, and not in the future");
  // SAP's literals have whole seconds: the last one that the window touches still belongs to it.
  const limit = end && new Date(Math.ceil(end.getTime() / 1000) * 1000);
  return {
    from,
    to,
    filter: odataAnd(
      from && odataDateCompare("LogStart", "ge", from),
      limit && odataDateCompare("LogStart", "lt", limit),
    ),
  };
}

/** The window as the results show it. */
export function describeWindow({ from, to }: TimeWindow) {
  return {
    from: from?.toISOString(),
    to: to.toISOString(),
    hours: from && Math.round(((to.getTime() - from.getTime()) / HOUR_MS) * 100) / 100,
  };
}
