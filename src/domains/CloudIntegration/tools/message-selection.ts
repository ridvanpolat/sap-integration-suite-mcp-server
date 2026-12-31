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
import {
  assertHeaderApplies,
  countMessages,
  endOf,
  epochMs,
  latestMessages,
  newestFirst,
  unusable,
  type MessageOrder,
  type MessageScope,
  type MplRecord,
} from "./diagnostics-support.js";

/** Up to this many messages are read as one list, at about 1 KB each. */
const ONE_LIST = 200;
/**
 * Messages that are looked at to tell those of the same second apart. With more of them in this one second, a number
 * can be too high by the rest.
 */
const SAME_SECOND = 100;

export interface Found extends Collection<MplRecord> {
  readonly total: number;
}

interface Listed extends Found {
  /** The number of this list, or of an earlier one, was larger than its entries: so it covers every match. */
  readonly countsAll: boolean;
}

export interface MessageSelection extends Found {
  /** The latest messages in a status, up to `max`, and how many there are. */
  inStatus(status: string, max: number, order?: MessageOrder): Promise<Found>;
  /** The newest message in a status, of which `latest` are the latest, as `inStatus` gave them. */
  newestIn(status: string, latest: Found): Promise<MplRecord | undefined>;
  /** How many messages in a status ended after `time`. `latest` as above. */
  endedAfter(status: string, time: number, latest: Found): Promise<number>;
  /** The message in a status that started first; undefined when there is none any more. `latest` as above. */
  startedFirst(status: string, latest: Found): Promise<MplRecord | undefined>;
  /**
   * True for a message that may have arrived, or changed its status, after the first list was read. The numbers of the
   * statuses can add up to more than `total` then.
   */
  readonly mayBeNew: (message: MplRecord) => boolean;
}

/**
 * The latest messages that match, up to `max`, and how many match in all. Asks for that number when the list can't
 * tell. SAP's documentation says that `$inlinecount` counts every match; its API definition says "retrieved entries".
 * If a tenant did the latter, a flow could pass for healthy because its failures aren't among the messages read. So
 * the number of a full list is only taken when one was larger than its list.
 *
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md
 */
export async function findMessages(
  client: SapClient,
  scope: MessageScope,
  max: number,
  { order, countsAll: known = false }: { order?: MessageOrder; countsAll?: boolean } = {},
): Promise<Listed> {
  const { items, total: said } = await latestMessages(client, scope, max, order);
  const countsAll = known || (said !== undefined && said > items.length);
  const isTotal = said !== undefined && said >= items.length && (countsAll || items.length < max);
  // A count comes later than the list, and some of its messages can have left the status by then.
  const total = isTotal ? said : Math.max(items.length, await countAll(client, scope, items.length));
  return { items, total, countsAll, complete: items.length >= total };
}

/** How many messages match, if a list with `read` of them doesn't say it. */
async function countAll(client: SapClient, scope: MessageScope, read: number): Promise<number> {
  if (!scope.only?.customHeader) return countMessages(client, scope);
  // By a custom header SAP counts in lists alone. The one that goes on after these messages is empty, or has the number.
  const { items, total = 0 } = await latestMessages(client, scope, 1, undefined, read);
  if (items.length === 0) return read;
  if (total > read) return total;
  throw unusable(
    "This tenant's lists don't say how many messages match, so nothing can be counted by the custom header of messageFilter. The other filters work without that number.",
  );
}

/** The first list of a call. From then on SAP is known to filter by a custom header, if the scope has one. */
export async function findFirst(...[client, scope, ...how]: Parameters<typeof findMessages>): Promise<Listed> {
  const found = await findMessages(client, scope, ...how);
  if (found.total > 0) await assertHeaderApplies(client, scope);
  return found;
}

/**
 * Whether the messages that didn't fit into a list of the latest have no end. SAP doesn't say how it sorts those, nor
 * whether they come before the others or after them. The last entry tells which kind goes on beyond the list. If the
 * list has both kinds, it has all of the other; if it is full of one kind, nothing shows whether there are others. A
 * report misses them then (docs/operations.md).
 */
const goesOnWithoutEnds = ({ complete, items }: Found) => !complete && epochMs(items.at(-1)?.LogEnd) === undefined;

export async function selectMessages(client: SapClient, scope: MessageScope): Promise<MessageSelection> {
  const having = (status: string, ...more: string[]): MessageScope => ({
    ...scope,
    filter: odataAnd(odataEq("Status", status), scope.filter, ...more),
  });

  // With room for one more, so that the list of a flow with exactly that many isn't full.
  const { countsAll, ...newest } = await findFirst(client, scope, ONE_LIST + 1);
  const known = new Map(newest.items.map(({ MessageGuid, Status }) => [MessageGuid, Status]));
  // The list holds whatever ended after this. SAP doesn't say where messages without an end stand in it.
  const oldestEnd = Math.min(...newest.items.flatMap(({ LogEnd }) => epochMs(LogEnd) ?? []));
  const latestTime = Math.max(...newest.items.map((message) => endOf(message) ?? 0));
  return {
    ...newest,
    async inStatus(status, max, order) {
      if (!newest.complete) return findMessages(client, having(status), max, { order, countsAll });
      const items = newest.items.filter((message) => message.Status === status).sort(newestFirst);
      return { items: items.slice(0, max), total: items.length, complete: items.length <= max };
    },
    async newestIn(status, latest) {
      const started =
        !newest.complete && goesOnWithoutEnds(latest)
          ? (await latestMessages(client, having(status), 1, "LogStart desc")).items
          : [];
      return [...latest.items, ...started].sort(newestFirst)[0];
    },
    async endedAfter(status, time, latest) {
      const isLater = (message: MplRecord) => (endOf(message) ?? 0) > time;
      if (latest.complete) return latest.items.filter(isLater).length;
      // `latest` was read after the first list. A message that it should have, going by its end, has left the status.
      // SAP doesn't say whether it sorts by the millisecond, so within the second of the last one nobody can tell.
      const listed = new Set(latest.items.map(({ MessageGuid }) => MessageGuid));
      const secondOf = ({ LogEnd }: MplRecord) => Math.floor((epochMs(LogEnd) ?? 0) / 1000);
      const last = latest.items.at(-1);
      const lastSecond = last?.LogEnd ? secondOf(last) : Number.POSITIVE_INFINITY;
      const others = newest.items.filter(
        (message) => message.Status === status && !listed.has(message.MessageGuid) && secondOf(message) <= lastSecond,
      );
      const later = [...latest.items, ...others].filter(isLater);
      // Messages can arrive in the status, or leave it, between two answers of SAP.
      const atMostAll = (count: number) => Math.min(latest.total, count);
      if (newest.complete) return atMostAll(later.length);

      // Messages without an end count by their start.
      const property = goesOnWithoutEnds(latest) ? "LogStart" : "LogEnd";
      // A list of the latest that reaches back to this time holds all with an end that ended after it.
      const reachesBack = (message: MplRecord) => epochMs(message.LogEnd) !== undefined && !isLater(message);
      if (property === "LogEnd" && (newest.items.some(reachesBack) || latest.items.some(reachesBack))) {
        return atMostAll(later.length);
      }
      // The time in a filter has whole seconds. With the earliest first, those that ended just before can be left out.
      const second = Math.floor(time / 1000) * 1000;
      const since = having(status, odataDateCompare(property, "ge", new Date(second)));
      const found = await findMessages(client, since, SAME_SECOND, { order: property, countsAll });
      const tooEarly = found.items.filter((message) => !isLater(message)).length;
      const filteredOut = later.filter((message) => (epochMs(message[property]) ?? 0) < second).length;
      return atMostAll(found.total - tooEarly + filteredOut);
    },
    async startedFirst(status, latest) {
      const known = newest.complete ? newest.items.filter((message) => message.Status === status) : latest.items;
      const { items } =
        newest.complete || latest.complete
          ? { items: known }
          : await latestMessages(client, having(status), 1, "LogStart");
      const startOf = (message: MplRecord) => epochMs(message.LogStart) ?? Number.MAX_SAFE_INTEGER;
      return [...items].sort((a, b) => startOf(a) - startOf(b))[0];
    },
    mayBeNew: (message) => {
      if (newest.complete) return false;
      if (known.has(message.MessageGuid)) return known.get(message.MessageGuid) !== message.Status;
      const end = epochMs(message.LogEnd);
      if (end === undefined) return (epochMs(message.LogStart) ?? 0) > latestTime;
      // Without any end in the list, nothing tells.
      return end > oldestEnd || oldestEnd === Number.POSITIVE_INFINITY;
    },
  };
}
