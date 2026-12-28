/**
 * src/domains/CloudIntegration/tools/related-messages.ts
 *
 * Follows a business document from one integration flow to the next. A flow that calls another one, or
 * hands over by a queue, starts a new message, and SAP gives all of them one correlation ID. The flow that
 * logs an order number is often not the one that fails.
 *
 * SAP recommends to ask for an ID without other filters, so the time window and the other limits of a
 * search don't apply here. Only `messageFilter` does, and the server applies it to what SAP returns:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md
 */

import type { SapClient } from "../../../core/apiClient.js";
import { odataEq } from "../../../core/odata.js";
import { readCollection } from "../../../core/odata-pages.js";
import { HEADERS, headersWith } from "./custom-headers.js";
import {
  MPL,
  MPL_ERROR_STATUSES,
  MPL_SELECT,
  summarizeMessage,
  unusable,
  type MplRecord,
} from "./diagnostics-support.js";
import { messageError } from "./message-errors.js";
import { fitsHeader, fitsProperties, type MessageFilter } from "./message-filter.js";

/** One request each. */
const MAX_CORRELATION_IDS = 10;
const MAX_ERRORS = 20;
const MESSAGES_PER_ID = 50;

const NO_HEADERS =
  "SAP's list of related messages came without their custom header properties, so nothing says which of them fit messageFilter. Call the tool without includeRelated.";

type Message = ReturnType<typeof summarizeMessage> & { readonly error?: string };
export type FoundMessage = Message & { readonly related?: readonly Message[] };

const WITH_ERROR: ReadonlySet<unknown> = new Set(MPL_ERROR_STATUSES);
const textOf = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export interface Followed {
  readonly messages: readonly FoundMessage[];
  /** False when messages or error texts were left out. */
  readonly complete: boolean;
  readonly notes: readonly string[];
}

/**
 * The messages found, each with the other messages of its correlation ID, the earliest first. Messages
 * found that share an ID stand in the list already, so the others are named once, at the first of them.
 */
export async function withRelated(
  client: SapClient,
  found: readonly MplRecord[],
  only?: MessageFilter,
): Promise<Followed> {
  const withHeaders = only?.customHeader !== undefined;
  const firstOf = new Map<string, MplRecord>();
  for (const message of found) {
    const id = textOf(message.CorrelationId);
    if (id && !firstOf.has(id)) firstOf.set(id, message);
  }
  const asked = [...firstOf].slice(0, MAX_CORRELATION_IDS);
  const lists = await Promise.all(
    asked.map(([id]) =>
      readCollection<MplRecord | null>(client, MPL, {
        $filter: odataEq("CorrelationId", id),
        $orderby: "LogStart",
        // One more than are shown: SAP's number is no proof (see findMessages).
        $top: MESSAGES_PER_ID + 1,
        $inlinecount: "allpages",
        $select: withHeaders ? `${MPL_SELECT},${HEADERS}` : MPL_SELECT,
        ...(withHeaders && { $expand: HEADERS }),
      }),
    ),
  );
  const known = new Set(found.map(({ MessageGuid: guid }) => guid));
  const fits = (message: MplRecord) => {
    if (!withHeaders) return fitsProperties(message, only);
    const headers = headersWith(message);
    if (!headers) throw unusable(NO_HEADERS);
    return fitsProperties(message, only) && fitsHeader(headers, only);
  };
  let leftOut = 0;
  const related = new Map(
    asked.map(([, first], index) => {
      const others = (lists[index]?.items ?? [])
        .slice(0, MESSAGES_PER_ID)
        .filter((message): message is MplRecord => message !== null && !known.has(message.MessageGuid));
      const fitting = others.filter(fits);
      leftOut += others.length - fitting.length;
      return [first, fitting] as const;
    }),
  );

  const failed = [...found, ...[...related.values()].flat()].filter(({ Status: status }) => WITH_ERROR.has(status));
  const read = failed.slice(0, MAX_ERRORS);
  const texts = await Promise.all(read.map((message) => messageError(client, message)));
  const errorOf = new Map(read.map((message, index) => [message, texts[index]?.text]));

  const summary = (message: MplRecord): Message => {
    const error = errorOf.get(message);
    return { ...summarizeMessage(message), ...(error && { error }) };
  };
  const cut = lists.filter(
    ({ items, total, complete }) => !complete || items.length > MESSAGES_PER_ID || (total ?? 0) > items.length,
  ).length;
  const notes = [
    ...(firstOf.size > asked.length
      ? [`Related messages were read for ${asked.length} of ${firstOf.size} correlation IDs.`]
      : []),
    ...(cut > 0
      ? [
          `For ${cut} correlation ID${cut > 1 ? "s" : ""}, SAP has more than ${MESSAGES_PER_ID} messages; the first ones were read.`,
        ]
      : []),
    ...(failed.length > read.length ? [`Error texts were read for ${read.length} of ${failed.length} messages.`] : []),
  ];
  return {
    messages: found.map((message) => {
      const others = related.get(message);
      return { ...summary(message), ...(others?.length && { related: others.map(summary) }) };
    }),
    complete: notes.length === 0,
    notes: [
      ...notes,
      ...(leftOut > 0
        ? [
            `Of the related messages, ${leftOut} ${leftOut > 1 ? "don't fit messageFilter and aren't" : "doesn't fit messageFilter and isn't"} shown.`,
          ]
        : []),
    ],
  };
}
