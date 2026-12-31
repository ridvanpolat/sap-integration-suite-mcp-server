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
import { sapGuid, timeSchema, untrustedSchema, untrustedTexts } from "../../../core/results.js";
import {
  assertHeaderApplies,
  earliestFirst,
  epochMs,
  flowName,
  flowOf,
  iso,
  type MessageScope,
} from "./diagnostics-support.js";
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
  readonly oldest?: {
    readonly messageGuid?: string;
    /** In a report on more than one flow. */
    readonly integrationFlow?: string;
    readonly startedAt: string;
    readonly endedAt?: string;
  };
}

type Unfinished = "RETRY" | "PROCESSING";

/** Null for a status that SAP didn't answer for. */
export interface OlderUnfinished {
  readonly retry: Older | null;
  readonly processing: Older | null;
}

/** What was found in one status, or a note that says why nothing is known. */
interface Read {
  readonly found: Older | null;
  readonly note?: string;
}

/**
 * Reads the messages in one status that started before `from`. The scope has no limit in time.
 * `isProven`: a list that wasn't empty has shown that the tenant filters by the custom header of the scope.
 */
function readerOf(client: SapClient, { filter, only }: MessageScope, from: Date, isProven: boolean) {
  const optional = new OptionalReads(client);
  let proof: Promise<void> | undefined;
  const provenBy = (scope: MessageScope) =>
    (proof ??= isProven ? Promise.resolve() : assertHeaderApplies(optional, scope));

  return async (status: Unfinished, { namesFlow = false } = {}): Promise<Read> => {
    const older = odataAnd(odataEq("Status", status), filter, odataDateCompare("LogStart", "lt", from));
    const scope = { filter: older, only };
    try {
      const { items, total } = await findMessages(optional, scope, EARLIEST, { order: "LogStart" });
      if (total === 0) return { found: { messages: 0 } };
      await provenBy(scope);
      const [first] = [...items].sort(earliestFirst);
      const names = {
        messageGuid: first?.MessageGuid ?? undefined,
        ...(first && namesFlow && { integrationFlow: flowOf(first) }),
      };
      const startedAt = iso(epochMs(first?.LogStart));
      const isRetried = status === "RETRY";
      // The end that SAP's log may give one in process says nothing about it.
      const endedAt = isRetried ? iso(epochMs(first?.LogEnd)) : undefined;
      return {
        found: { messages: total, ...(startedAt && { oldest: { ...names, startedAt, endedAt } }) },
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
}

const notesOf = (...reads: readonly Read[]) => reads.flatMap(({ note }) => note ?? []);

/** For a report on one integration flow: those in RETRY and those in PROCESSING. */
export async function olderUnfinished(
  ...scope: Parameters<typeof readerOf>
): Promise<{ readonly older: OlderUnfinished; readonly notes: readonly string[] }> {
  const read = readerOf(...scope);
  const [retry, processing] = await Promise.all([read("RETRY"), read("PROCESSING")]);
  return { older: { retry: retry.found, processing: processing.found }, notes: notesOf(retry, processing) };
}

/** For a report on errors, of one integration flow or of all: those in RETRY, and which flow the oldest belongs to. */
export async function olderInRetry(
  ...scope: Parameters<typeof readerOf>
): Promise<{ readonly older: Pick<OlderUnfinished, "retry">; readonly notes: readonly string[] }> {
  const retry = await readerOf(...scope)("RETRY", { namesFlow: true });
  return { older: { retry: retry.found }, notes: notesOf(retry) };
}

const oldestSchema = z.object({
  message_guid: z.string().optional(),
  started_at: timeSchema(),
  ended_at: timeSchema().optional().describe("In RETRY: when the latest attempt ended"),
});

const olderSchemaWith = <T extends z.ZodType>(oldest: T) =>
  z.object({ messages: z.int(), oldest: oldest.optional().describe("The one that started first") }).nullable();

const olderSchema = olderSchemaWith(oldestSchema);

// A message removed from an external broker keeps RETRY:
// https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/message-status-733a57b.md
const IN_RETRY =
  "SAP tries these again. A message that was removed from an external broker stays in RETRY as well, SAP says";

export const olderUnfinishedSchema = z
  .object({ retry: olderSchema.describe(IN_RETRY), processing: olderSchema })
  .describe(
    "Messages that started before the window and aren't finished at the time of the call. No other field counts them, nor does the verdict. Null where SAP doesn't answer; basis.notes says why",
  );

export const olderInRetrySchema = z
  .object({
    retry: olderSchemaWith(oldestSchema.extend({ untrusted: untrustedSchema("integration_flow_id") })).describe(
      IN_RETRY,
    ),
  })
  .describe(
    "Messages with an error that started before the window and aren't finished at the time of the call. No other field counts them. Null if SAP doesn't answer; basis.notes says why",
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

/** The same for `olderInRetry`. */
export function olderInRetryOf({ retry }: Pick<OlderUnfinished, "retry">) {
  const found = olderOf(retry);
  const untrusted = untrustedTexts({ integration_flow_id: flowName(retry?.oldest?.integrationFlow) });
  return { retry: found && { ...found, oldest: found.oldest && { ...found.oldest, untrusted } } };
}
