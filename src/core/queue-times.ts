/**
 * src/core/queue-times.ts
 *
 * Times as limits for the messages of a queue, the same in the cloud and on an edge runtime (docs/adr/0018, section 2).
 */

import { ToolInputError } from "./errors.js";
import { pointInTime } from "./point-in-time.js";

/** As SAP takes a time: in milliseconds since 1970. */
export const epochMilliseconds = (name: string, value: string | undefined): string | undefined =>
  pointInTime(name, value)?.getTime().toString();

const TIMES: ReadonlySet<string> = new Set(["createdAfter", "createdBefore"]);

const FIRST_MS = Date.parse("1971-01-01T00:00:00Z");
/** The caller's clock can be a little ahead of this one. */
const AHEAD_MS = 5 * 60_000;

/**
 * Refuses the filters of a move or a retry that don't say which messages are meant. Some programs send the year 1, 1970 or
 * 9999 when they have no time, and one that is still to come is mostly in the wrong zone. Either could leave the whole
 * queue, and that has to be said.
 */
export function requireLimit(filters: Readonly<Record<string, string>>): void {
  const isLimit = ([name, value]: readonly [string, string]) =>
    !TIMES.has(name) || (Number(value) >= FIRST_MS && Number(value) <= Date.now() + AHEAD_MS);
  if (Object.entries(filters).some(isLimit)) return;
  throw new ToolInputError(
    `${Object.keys(filters).join(" and ")}: a time in 1970 or before, or one that is still to come, doesn't say which messages are meant, because it could leave the whole queue. Give another limit, or leave it out and set allMessages: true if the whole queue is meant. Nothing was sent.`,
  );
}
