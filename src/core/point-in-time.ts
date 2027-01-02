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

/** The instant that the argument `name` gives; refuses a time without a zone. */
export function pointInTime(name: string, value: string): Date;
export function pointInTime(name: string, value: string | undefined): Date | undefined;
export function pointInTime(name: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const ms = ZONED_TIME.test(value) ? Date.parse(value) : Number.NaN;
  if (!isPlainTime(ms)) {
    throw new ToolInputError(`${name} must be an ISO 8601 time with a zone, for example 2026-12-24T08:00:00Z`);
  }
  return new Date(ms);
}
