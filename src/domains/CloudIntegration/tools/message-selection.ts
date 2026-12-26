/**
 * src/domains/CloudIntegration/tools/message-selection.ts
 *
 * The messages of a selection by their status, with few requests. A list says how many messages match
 * (`$inlinecount`), so it takes the place of a count. The first one holds the newest messages in any
 * status: when SAP has no more than these, it answers every question about them. Otherwise SAP is asked for
 * each status, because it documents no "or" for this list.
 */

import type { SapClient } from "../../../core/apiClient.js";
import { odataAnd, odataDateCompare, odataEq } from "../../../core/odata.js";
import type { Collection } from "../../../core/odata-pages.js";
import { countMessages, endOf, epochMs, latestMessages, type MplRecord } from "./diagnostics-support.js";

/** Messages in the first list, at about 1 KB each. */
const ONE_LIST = 200;
/** Messages that are looked at to tell those of the same second apart. */
const SAME_SECOND = 100;

export interface Found extends Collection<MplRecord> {
  readonly total: number;
}

export interface MessageSelection extends Found {
  /** The latest messages in a status, up to `max`, and how many there are. */
  inStatus(status: string, max: number): Promise<Found>;
  /** How many messages completed after this one had ended; undefined when SAP gives no time. */
  completedAfter(message: MplRecord): Promise<number | undefined>;
}

export async function selectMessages(client: SapClient, scope: string | undefined): Promise<MessageSelection> {
  const read = async (filter: string | undefined, max: number, order?: "LogEnd"): Promise<Found> => {
    const { items, total: said } = await latestMessages(client, filter, max, order);
    // An answer without a number is no proof that there are no messages.
    const total = said !== undefined && said >= 0 ? said : await countMessages(client, filter);
    return { items, total, complete: items.length >= total };
  };
  const having = (status: string) => odataAnd(odataEq("Status", status), scope);

  const newest = await read(scope, ONE_LIST);
  // The list holds whatever ended after this. SAP doesn't say where messages without an end stand in it.
  const oldestEnd = Math.min(...newest.items.flatMap(({ LogEnd }) => epochMs(LogEnd) ?? []));
  return {
    ...newest,
    async inStatus(status, max) {
      if (!newest.complete) return read(having(status), max);
      const items = newest.items.filter((message) => message.Status === status);
      return { items: items.slice(0, max), total: items.length, complete: items.length <= max };
    },
    async completedAfter(message) {
      const end = endOf(message);
      if (end === undefined) return undefined;
      const isLater = (other: MplRecord) => (endOf(other) ?? 0) > end;
      if (newest.complete || end >= oldestEnd) {
        return newest.items.filter((other) => other.Status === "COMPLETED" && isLater(other)).length;
      }
      // SAP compares whole seconds. With the earliest first, those that ended just before can be left out.
      const since = odataAnd(having("COMPLETED"), odataDateCompare("LogEnd", "gt", new Date(end)));
      const { total, items } = await read(since, SAME_SECOND, "LogEnd");
      return total - items.filter((other) => !isLater(other)).length;
    },
  };
}
