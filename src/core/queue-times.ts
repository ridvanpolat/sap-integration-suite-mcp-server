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

/** No message in a queue is that old. */
const FIRST_MS = Date.parse("2010-01-01T00:00:00Z");
/** The caller's clock and this one can differ a little. */
const TOLERANCE_MS = 5 * 60_000;

/**
 * Refuses the filters of a move or a retry that don't say which messages are meant. Some programs send the year 1, 1970 or
 * 9999 when they have no time, and one that is still to come is mostly in the wrong zone. Either can leave the whole
 * queue, and that has to be said. "Until now" is a limit, because it leaves out what comes in later. But next to such a
 * time it is only the other end of a period that nobody has given.
 */
export function requireLimit(filters: Readonly<Record<string, string>>): void {
  const names = Object.keys(filters);
  const aheadMs = (name: string) => Number(filters[name]) - Date.now();
  const isNoTime = (name: string) =>
    TIMES.has(name) && !(Number(filters[name]) >= FIRST_MS && aheadMs(name) <= TOLERANCE_MS);
  const isUntilNow = (name: string) => name === "createdBefore" && aheadMs(name) >= -TOLERANCE_MS;
  const limits = names.filter((name) => !isNoTime(name));
  if (limits.some((name) => limits.length === names.length || !isUntilNow(name))) return;
  const untilNow = limits.length > 0 ? ", nor does createdBefore with the present time next to it" : "";
  throw new ToolInputError(
    `${names.filter(isNoTime).join(" and ")}: a time before 2010, or one that is still to come, doesn't say which messages are meant${untilNow}. Some programs send one when they have none. Give another limit, or allMessages: true instead if the whole queue is meant. Nothing was sent.`,
  );
}
