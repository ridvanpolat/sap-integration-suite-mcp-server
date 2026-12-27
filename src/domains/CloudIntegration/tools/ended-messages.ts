/**
 * src/domains/CloudIntegration/tools/ended-messages.ts
 *
 * sap_cpi_list_ended_messages (docs/adr/0026): the headers of all messages that ended in a time span, for a program
 * that keeps them longer than SAP does. It reads in bulk, so it is there only when the operator turns it on. It reads
 * no payload, no attachment and no trace.
 */

import { z } from "zod";
import { SapApiError } from "../../../core/apiClient.js";
import { canPass } from "../../../core/errors.js";
import { REDACTED, isSensitiveKey } from "../../../core/redaction.js";
import { defineTool, type ToolContext } from "../../../core/tools.js";
import { MPL_ERROR_STATUSES } from "./diagnostics-support.js";
import { describePage, endedListOutput, type CustomHeader } from "./ended-messages-output.js";
import {
  SETTLING_MS,
  cursorFor,
  cutPage,
  fromCursor,
  readStretch,
  spanOf,
  startOf,
  unusable,
  type EndedMessage,
  type ListedRecord,
} from "./ended-messages-page.js";
import { STATE_REQUEST, describeBasis, externalLogging, logLevelsOf, withNotes } from "./message-basis.js";
import { messageError, type MessageError } from "./message-errors.js";
import { fromSchema, sinceHoursSchema, toSchema } from "./time-window.js";

const MAX_HEADERS = 20;
/** Error texts cost a request each. SAP limits the requests of a tenant, so they aren't sent all at once. */
const MAX_ERRORS = 50;
const ERRORS_AT_ONCE = 5;
/** Room for one message and what stands around it, however long its texts are. */
const LEAST_RESULT_BYTES = 8 * 1024;

const WITH_ERROR: ReadonlySet<unknown> = new Set(MPL_ERROR_STATUSES);

const EMPTY_SPAN =
  "There is nothing to read yet: without `to` the list ends five minutes before now, and `from` is later than that.";
const NOT_SETTLED =
  "The list goes up to less than five minutes ago. SAP may log a message later than it ended, so some of them can be missing.";
const NO_ROOM =
  "More messages were read than MCP_MAX_RESULT_BYTES leaves room for. The next page reads them again, which a smaller `top` avoids.";

/** The properties with these names. A program would take a message without them for one that has none. */
function headersOf(record: ListedRecord, names: readonly string[], mask: boolean): CustomHeader[] {
  if (names.length === 0) return [];
  const linked = record.CustomHeaderProperties;
  const properties = (linked as { results?: unknown } | null | undefined)?.results ?? linked;
  if (!Array.isArray(properties)) {
    throw unusable(
      "SAP's list came without the custom header properties that were asked for. Call the tool without headerNames, and read them message by message with sap_cpi_get_message_processing_logs.",
    );
  }
  return names.flatMap((name) =>
    (properties as Array<{ Name?: unknown; Value?: unknown } | null>).flatMap((property) => {
      const value = property?.Name === name ? property.Value : undefined;
      if (value === undefined || value === null) return [];
      if (mask && isSensitiveKey(name)) return [{ name, value: REDACTED }];
      return [{ name, value: typeof value === "string" ? value : JSON.stringify(value) }];
    }),
  );
}

interface ErrorTexts {
  /** The messages whose text SAP was asked for, with what it had. */
  readonly read: ReadonlyMap<EndedMessage, MessageError | undefined>;
  /** The codes with which SAP refused others. */
  readonly refused: readonly string[];
}

/** The error texts of the first messages with an error. One that SAP can't give doesn't fail the whole list. */
async function readErrors(ctx: ToolContext, messages: readonly EndedMessage[], most: number): Promise<ErrorTexts> {
  const asked = messages.filter(({ record }) => WITH_ERROR.has(record.Status)).slice(0, most);
  const read = new Map<EndedMessage, MessageError | undefined>();
  const refused: string[] = [];
  const readOne = async (message: EndedMessage) => {
    try {
      read.set(message, await messageError(ctx.client, message.record));
    } catch (error) {
      // What can pass fails the call: sent again, it brings the text.
      if (!(error instanceof SapApiError) || canPass(error)) throw error;
      refused.push(error.code);
    }
  };
  for (let start = 0; start < asked.length; start += ERRORS_AT_ONCE) {
    await Promise.all(asked.slice(start, start + ERRORS_AT_ONCE).map(readOne));
  }
  return { read, refused };
}

const refusalNote = (codes: readonly string[]) =>
  `SAP didn't give the error text of ${codes.length} message${codes.length > 1 ? "s" : ""} (${[...new Set(codes)].sort().join(", ")}). They are marked as not read.`;

export const endedMessagesTools = [
  defineTool({
    name: "sap_cpi_list_ended_messages",
    description:
      "List the headers of all messages that ended in a time window, the earliest end first, page by page, so that none is missed: status, times, IDs and the custom header properties you name. It is for a program that keeps them. To find out what fails or where a document is, use sap_cpi_summarize_failures, sap_cpi_get_process_health or sap_cpi_find_messages_by_business_key. Call it again with the cursor of the result until there is none. `covered` says which time span the messages so far are complete for.",
    access: { level: "read" },
    optIn: { setting: "MCP_ENABLE_MESSAGE_LIST", isOn: (config) => config.messageList },
    inputSchema: {
      sinceHours: sinceHoursSchema.describe("Messages that ended within the last n hours (1-720, defaults to 24)"),
      from: fromSchema.describe(
        "Messages that ended at or after this time, ISO 8601 with a zone, e.g. 2026-12-24T08:00:00Z. For the next run, the end of `covered` on the last page",
      ),
      to: toSchema.describe(
        "Messages that ended before this time, ISO 8601 with a zone. Five minutes ago when omitted, because SAP may log a message later than it ended",
      ),
      cursor: z
        .string()
        .min(1)
        .max(500)
        .optional()
        .describe("From the result before, to go on with its list. It holds the time window, so leave that out"),
      top: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .default(50)
        .describe("Maximum messages to return (1-1000). A page can be shorter although there are more"),
      headerNames: z
        .array(z.string().min(1).max(200))
        .max(MAX_HEADERS)
        .optional()
        .default([])
        .describe(`Custom header properties to include, by their exact names (up to ${MAX_HEADERS})`),
      errorTexts: z
        .number()
        .int()
        .min(0)
        .max(MAX_ERRORS)
        .optional()
        .default(0)
        .describe(
          `For how many messages with an error, the first ones on the page, to include the error text and its fingerprint (0-${MAX_ERRORS}). Each takes one request to SAP`,
        ),
    },
    outputSchema: endedListOutput,
    identifiers: {},
    details: [
      "**Pages.** Messages come in the order of their end, those with the same end in the order of their GUID, and so on every call. A page ends with a whole second, so it can be shorter than `top`, or even empty, although there are more. The list is at its end when the result has no `page.next`: until then, call the tool again with `page.next.cursor`.",
      "**When one second holds more messages than a page**, the tool reads that second whole and gives its messages out over several pages. `summary.covered.to` stays at the start of the second until the page that has the last of them. So a run that stops in between and starts again there gets some of these messages twice, and misses none. Each of these pages reads the whole second from SAP again, which a larger `top` saves. A second with more than 5,000 messages is refused with `PAYLOAD_TOO_LARGE`. The error names the second, and the `from` with which the list goes on after it, without its messages.",
      "**The next run** starts at `summary.covered.to` of the last page that you have kept, as `from`, whether or not the list was at its end. Keep messages by their GUID: one that ends again, for example after a retry, comes again with its new end. Without `to` the list ends five minutes before now, because SAP doesn't say how soon it logs a message. SAP also marks a message as `ABANDONED` some time after its processing was interrupted, and doesn't say which end it gets, so read the last day again once a day.",
      "**Messages with an error** have `error_read`. It is `false` if the text wasn't asked for, or if SAP didn't give it; `basis.notes` has the reason then. With `top` and `errorTexts` both 50, a page has every text there is. For one message, use `sap_cpi_get_message_processing_logs` with `detail: error_info`.",
      "**Long pages.** The default `MCP_MAX_RESULT_BYTES` of 1 MiB holds about 1,000 messages with six short custom header properties each. A page that would be longer has fewer messages, and none is cut off. The setting has to be 8,192 at least.",
      "**Custom header properties** whose name is one of a credential, such as `ApiToken`, show `[REDACTED]` (`MCP_REDACT_SECRETS`).",
      "The tool hasn't run against an SAP tenant yet. [ADR 0026](adr/0026-listing-ended-messages.md) says what it takes from SAP's documentation, and what only a tenant can show. [Listing every message](operations.md#listing-every-message) has the settings and the calls for a program that keeps message headers.",
    ],
    sapRequests: {
      "A page, whatever its length": "1",
      "In addition, for each message whose error text is read (up to `errorTexts`)": "1",
      "In addition, for a page that starts with a second of more messages than it takes, for each 1,000 of them (up to 5,000)":
        "1",
      "A further page of the same second, for each 1,000 messages of it": "1",
      ...STATE_REQUEST,
    },
    handler: async (args, ctx) => {
      if (ctx.config && ctx.config.maxResultBytes < LEAST_RESULT_BYTES) {
        const reason = `This tool needs MCP_MAX_RESULT_BYTES of at least ${LEAST_RESULT_BYTES}, because no message may get lost where a result is shortened.`;
        return ctx.fail("PAYLOAD_TOO_LARGE", reason);
      }
      const now = Date.now();
      const { span, at } = args.cursor === undefined ? startOf(spanOf(args, now)) : fromCursor(args.cursor, now);
      const isEmpty = span.from === span.to;
      const names = [...new Set(args.headerNames)];
      const reading = { client: ctx.client, span, top: args.top, withHeaders: names.length > 0 };
      const [stretch, external] = await Promise.all([
        isEmpty ? { messages: [], until: span.to } : readStretch(reading, at),
        externalLogging(ctx),
      ]);

      const { messages: candidates } = cutPage(stretch, span, args.top);
      const mask = ctx.config?.redactSecrets !== false;
      const headers = new Map(candidates.map((message) => [message, headersOf(message.record, names, mask)]));
      const errors = await readErrors(ctx, candidates, args.errorTexts);

      return ctx.page((most) => {
        const { messages, next } = cutPage(stretch, span, Math.min(args.top, most));
        const basis = describeBasis({
          window: { from: new Date(span.from), to: new Date(span.to) },
          externalLogging: external,
          logLevels: logLevelsOf(messages.map(({ record }) => record)),
          nothingFound: args.cursor === undefined && !isEmpty && messages.length === 0 && next === undefined,
        });
        const notes = [
          ...(isEmpty ? [EMPTY_SPAN] : []),
          ...(!isEmpty && span.to > now - SETTLING_MS ? [NOT_SETTLED] : []),
          ...(errors.refused.length > 0 ? [refusalNote(errors.refused)] : []),
          ...(messages.length < candidates.length ? [NO_ROOM] : []),
        ];
        return describePage({
          window: span,
          covered: {
            from: Math.max(span.from, at.second),
            to: next ? Math.max(span.from, next.second) : span.to,
          },
          messages,
          details: (message) => ({
            headers: headers.get(message) ?? [],
            error: WITH_ERROR.has(message.record.Status)
              ? { read: errors.read.has(message), found: errors.read.get(message) }
              : undefined,
          }),
          nextCursor: next && cursorFor(span, next),
          basis: withNotes(basis, notes),
        });
      });
    },
  }),
];
