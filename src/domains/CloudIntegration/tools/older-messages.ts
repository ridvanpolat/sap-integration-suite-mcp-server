/**
 * src/domains/CloudIntegration/tools/older-messages.ts
 *
 * What a report on a time window misses: messages that started before it and aren't finished. SAP can try one again for
 * days, and by its start it belongs to the day on which it arrived. A report can do without them, so SAP is asked for
 * them last, and where it doesn't answer, a note takes their place.
 */

import { z } from "zod";
import { OptionalReads, type SapClient } from "../../../core/apiClient.js";
import { errorCodeOf, toErrorResult } from "../../../core/errors.js";
import { RequestCancelledError } from "../../../core/http/transport.js";
import { odataAnd, odataDateCompare, odataEq } from "../../../core/odata.js";
import { sapGuid, timeSchema } from "../../../core/results.js";
import { assertHeaderApplies, earliestFirst, epochMs, iso, type MessageScope } from "./diagnostics-support.js";
import { logLevelsOf } from "./message-basis.js";
import { findMessages } from "./message-selection.js";

/** So many are read, the earliest first. Fewer need no request of their own for their number. */
const EARLIEST = 20;

// https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/setting-log-levels-4e6d3fc.md
const RETRY_NOT_LOGGED =
  "Messages from before the window that are in RETRY were logged at level ERROR, where SAP doesn't record a retry that succeeds. So they may have been delivered.";

interface Older {
  readonly messages: number;
  /** The one that started first, and for one in RETRY, when its latest attempt ended. */
  readonly oldest?: { readonly messageGuid?: string; readonly startedAt: string; readonly endedAt?: string };
}

type Unfinished = "RETRY" | "PROCESSING";

/** Null for a status that SAP didn't answer for. */
export interface OlderUnfinished {
  readonly retry: Older | null;
  readonly processing: Older | null;
}

/**
 * The messages that started before `from` and are still in RETRY or in PROCESSING. The scope has no limit in time.
 * `isProven`: a list that wasn't empty has shown that the tenant filters by the custom header of the scope.
 */
export async function olderUnfinished(
  client: SapClient,
  { filter, only }: MessageScope,
  from: Date,
  isProven: boolean,
): Promise<{ readonly older: OlderUnfinished; readonly notes: readonly string[] }> {
  const optional = new OptionalReads(client);
  let proof: Promise<void> | undefined;
  const provenBy = (scope: MessageScope) =>
    (proof ??= isProven ? Promise.resolve() : assertHeaderApplies(optional, scope));

  const read = async (status: Unfinished): Promise<{ found: Older | null; note?: string }> => {
    const older = odataAnd(odataEq("Status", status), filter, odataDateCompare("LogStart", "lt", from));
    const scope = { filter: older, only };
    try {
      const { items, total } = await findMessages(optional, scope, EARLIEST, { order: "LogStart" });
      if (total === 0) return { found: { messages: 0 } };
      await provenBy(scope);
      const [first] = [...items].sort(earliestFirst);
      const messageGuid = first?.MessageGuid ?? undefined;
      const startedAt = iso(epochMs(first?.LogStart));
      const isRetried = status === "RETRY";
      // The end that SAP's log may give one in process says nothing about it.
      const endedAt = isRetried ? iso(epochMs(first?.LogEnd)) : undefined;
      return {
        found: { messages: total, ...(startedAt && { oldest: { messageGuid, startedAt, endedAt } }) },
        ...(isRetried && logLevelsOf(items).includes("ERROR") && { note: RETRY_NOT_LOGGED }),
      };
    } catch (err) {
      if (err instanceof RequestCancelledError) throw err;
      const code = errorCodeOf(toErrorResult(err)) ?? "INTERNAL_ERROR";
      return {
        found: null,
        note: `How many messages from before the window are still in ${status} isn't known: ${code}.`,
      };
    }
  };
  const [retry, processing] = await Promise.all([read("RETRY"), read("PROCESSING")]);
  return {
    older: { retry: retry.found, processing: processing.found },
    notes: [retry, processing].flatMap(({ note }) => note ?? []),
  };
}

const olderSchema = z
  .object({
    messages: z.int(),
    oldest: z
      .object({
        message_guid: z.string().optional(),
        started_at: timeSchema(),
        ended_at: timeSchema().optional().describe("In RETRY: when the latest attempt ended"),
      })
      .optional()
      .describe("The one that started first"),
  })
  .nullable();

// A message removed from an external broker keeps RETRY:
// https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/message-status-733a57b.md
export const olderUnfinishedSchema = z
  .object({
    retry: olderSchema.describe(
      "SAP tries these again. A message that was removed from an external broker stays in RETRY as well, SAP says",
    ),
    processing: olderSchema,
  })
  .describe(
    "Messages that started before the window and aren't finished at the time of the call. No other field counts them, nor does the verdict. Null where SAP doesn't answer; basis.notes says why",
  );

const olderOf = (found: Older | null) =>
  found && {
    messages: found.messages,
    oldest: found.oldest && {
      message_guid: sapGuid(found.oldest.messageGuid),
      started_at: found.oldest.startedAt,
      ended_at: found.oldest.endedAt,
    },
  };

/** The structured form. */
export const olderUnfinishedOf = ({ retry, processing }: OlderUnfinished) => ({
  retry: olderOf(retry),
  processing: olderOf(processing),
});
