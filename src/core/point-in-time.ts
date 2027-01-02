/**
 * src/core/point-in-time.ts
 *
 * A point in time as a caller gives it. Without a zone it could mean two instants, so it has to have one.
 */

import { ToolInputError } from "./errors.js";

const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

const FIRST_MS = Date.parse("0000-01-01T00:00:00Z");
const LAST_MS = Date.parse("9999-12-31T23:59:59.999Z");

/** True for an instant whose year has four digits. Others can't be written as a common ISO 8601 time. */
export const isPlainTime = (ms: number): boolean => ms >= FIRST_MS && ms <= LAST_MS;

/** False for 31 November, which `Date.parse` takes for 1 December. */
const isDay = (day: string): boolean => new Date(Date.parse(`${day}T00:00:00Z`)).toISOString().startsWith(day);

/** The instant that the argument `name` gives; refuses a time without a zone, and a day that doesn't exist. */
export function pointInTime(name: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const ms = ZONED_TIME.test(value) ? Date.parse(value) : Number.NaN;
  if (!isPlainTime(ms)) {
    throw new ToolInputError(`${name} must be an ISO 8601 time with a zone, for example 2026-12-24T08:00:00Z`);
  }
  const day = value.slice(0, 10);
  if (!isDay(day)) throw new ToolInputError(`${name} has a day that doesn't exist: ${day}`);
  return new Date(ms);
}

/**
 * The same as SAP's queues take it: in milliseconds since 1970. Some programs send the year 1 or 1970 for "no time". As a
 * limit that would leave the whole queue.
 */
export function epochMilliseconds(name: string, value: string | undefined): string | undefined {
  const ms = pointInTime(name, value)?.getTime();
  if (ms !== undefined && ms <= 0) {
    throw new ToolInputError(`${name} must be later than 1970-01-01T00:00:00Z: SAP counts the milliseconds since then`);
  }
  return ms?.toString();
}
