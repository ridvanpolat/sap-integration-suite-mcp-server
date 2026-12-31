/**
 * src/domains/CloudIntegration/tools/process-health.ts
 *
 * sap_cpi_get_process_health: whether one integration flow is deployed and works, what became of its
 * messages, when it last failed and last succeeded, and whether it fails or hangs now. Reads
 * specs/CloudIntegration/IntegrationContent.yaml and MessageProcessingLogs.yaml.
 */

import { z } from "zod";
import { sapObject } from "../../../core/agent-audit/identifiers.js";
import type { SapClient } from "../../../core/apiClient.js";
import { odataAnd, odataEq, odataKey } from "../../../core/odata.js";
import { defineTool } from "../../../core/tools.js";
import { health, healthOutput } from "./diagnostics-output.js";
import {
  MPL_ERROR_STATUSES,
  TEXT_ACCEPT,
  compact,
  endOf,
  epochMs,
  isMissing,
  iso,
  newestFirst,
  type MplRecord,
} from "./diagnostics-support.js";
import { ERROR_FINGERPRINT } from "./error-fingerprint.js";
import {
  STATE_REQUEST,
  describeBasis,
  externalLogging,
  failureRate,
  keepsSuccesses,
  logLevelsOf,
  withNotes,
} from "./message-basis.js";
import { errorExcerpt, messageError } from "./message-errors.js";
import { filterClauses, messageFilterSchema } from "./message-filter.js";
import { selectMessages, type Found, type MessageSelection } from "./message-selection.js";
import { olderUnfinished } from "./older-messages.js";
import { describeWindow, fromSchema, sinceHoursSchema, timeWindow, toSchema } from "./time-window.js";

/** Messages of each status with an error whose log level is looked at. */
const LEVEL_SAMPLE = 100;
/**
 * Messages, completed or in process, that are looked at for new ones. Not only the newest: SAP doesn't say
 * that its log shows messages in the order in which they ended.
 */
const NEW_SAMPLE = 20;
/** The statuses that are counted together as `other`, and one by one. */
const OTHERS = ["CANCELLED", "DISCARDED", "ABANDONED"];

const add = (numbers: readonly number[]) => numbers.reduce((all, number) => all + number, 0);
const sum = (found: readonly Found[]) => add(found.map(({ total }) => total));

/** Deployment status of an integration flow, with the error when it didn't start; undefined when not deployed. */
export async function deploymentOf(client: SapClient, integrationFlowId: string) {
  const path = `/api/v1/IntegrationRuntimeArtifacts${odataKey(integrationFlowId)}`;
  let deployment: Record<string, unknown>;
  try {
    deployment = (await client.get<Record<string, unknown>>(path)).data ?? {};
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
  const status = typeof deployment["Status"] === "string" ? deployment["Status"] : undefined;
  let error: string | undefined;
  if (status !== "STARTED") {
    try {
      const { data } = await client.get<unknown>(`${path}/ErrorInformation/$value`, undefined, TEXT_ACCEPT);
      const text = typeof data === "string" ? data : JSON.stringify(data ?? "");
      error = text.length > 2 ? errorExcerpt(text) : undefined;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }
  return compact({
    status,
    version: deployment["Version"],
    type: deployment["Type"],
    deployedBy: deployment["DeployedBy"],
    deployedOn: iso(epochMs(deployment["DeployedOn"])),
    error,
  });
}

type Verdict = "healthy" | "degraded" | "failing" | "no_messages" | "not_deployed";

/** Needs evidence: silence is no proof of health, and without a failure rate no flow is called failing for its messages. */
function verdictOf(facts: {
  deployment: { status?: string } | undefined;
  total: number;
  withError: number;
  rate: number | null;
}): Verdict {
  if (!facts.deployment) return "not_deployed";
  if (facts.deployment.status !== "STARTED") return "failing";
  if (facts.total === 0) return "no_messages";
  if (facts.rate !== null && facts.rate >= 0.5) return "failing";
  return facts.withError > 0 ? "degraded" : "healthy";
}

type ErrorStatus = (typeof MPL_ERROR_STATUSES)[number];

interface Outcomes {
  readonly completed: Found;
  readonly lastCompleted: MplRecord | undefined;
  readonly errors: Readonly<Record<ErrorStatus, Found>>;
  /** Of each status with an error that occurs, the newest message. */
  readonly newestOfEach: ReadonlyArray<{ readonly status: ErrorStatus; readonly message: MplRecord }>;
  /** Every message with an error that was read. */
  readonly withError: readonly MplRecord[];
  readonly rate: number | null;
}

/** The newest error and the last success, and how many messages had the other outcome after each: is it failing now? */
async function lastOutcomes(
  messages: MessageSelection,
  { completed, lastCompleted, errors, newestOfEach, withError, rate }: Outcomes,
) {
  const completedAt = endOf(lastCompleted);
  const [newest] = [...newestOfEach].sort((a, b) => newestFirst(a.message, b.message));
  if (!newest) return { lastCompleted: iso(completedAt) };
  const failedAt = endOf(newest.message);
  // Where the log keeps failures only, "0 completed since" and an old last success would read as an outage. For the
  // last success that is so if any error after it comes from such a time: others may have succeeded in between.
  const isLater = (message: MplRecord) => (endOf(message) ?? 0) > (completedAt ?? 0);
  const isLast = withError.filter(isLater).every((message) => keepsSuccesses(message, rate));

  const countCompleted = () =>
    failedAt === undefined ? undefined : messages.endedAfter("COMPLETED", failedAt, completed);
  const countErrors = async () => {
    if (completed.total === 0) return sum(Object.values(errors));
    if (completedAt === undefined) return undefined;
    const since = newestOfEach.filter(({ message }) => isLater(message));
    return add(await Promise.all(since.map(({ status }) => messages.endedAfter(status, completedAt, errors[status]))));
  };
  const [completedSince, errorsSinceLastCompleted] = await Promise.all([
    keepsSuccesses(newest.message, rate) ? countCompleted() : null,
    isLast ? countErrors() : null,
  ]);
  return {
    newestError: {
      messageGuid: newest.message.MessageGuid ?? undefined,
      status: newest.status,
      at: iso(failedAt),
      completedSince,
    },
    ...(isLast && { lastCompleted: iso(completedAt) }),
    errorsSinceLastCompleted,
  };
}

/** Of the messages in process, the one that started first. */
async function oldestOf(messages: MessageSelection, processing: Found) {
  const oldest = await messages.startedFirst("PROCESSING", processing);
  const startedAt = iso(epochMs(oldest?.LogStart));
  return startedAt ? { messageGuid: oldest?.MessageGuid ?? undefined, startedAt } : undefined;
}

export const processHealthTools = [
  defineTool({
    name: "sap_cpi_get_process_health",
    description:
      "Health of one integration flow: deployment status, message counts by status for a time window, failure rate, the latest message with an error and its text, how many messages completed since the newest error, when one last completed, how many had an error since then, when the oldest one in process started, and a verdict (healthy, degraded, failing, no_messages, not_deployed). All of this goes by the messages that started in the window; how many older ones aren't finished comes with it. `basis` says what the verdict rests on, and why there is no failure rate when SAP's log can't carry one.",
    access: { level: "read" },
    inputSchema: {
      integrationFlowId: z.string().min(1).describe("Technical ID of the integration flow"),
      sinceHours: sinceHoursSchema,
      from: fromSchema,
      to: toSchema,
      messageFilter: messageFilterSchema,
    },
    outputSchema: healthOutput,
    identifiers: { integrationFlowId: sapObject.flow },
    sapRequests: {
      "A flow with at most 200 messages in the window, none with an error": "4",
      "A flow with at most 200 messages in the window, some with an error": "5",
      "A flow with more messages, none with an error": "9",
      "A flow with more messages, the newest error among the latest 200": "10",
      "A flow with more messages, the newest error before the latest 200": "11",
      "In addition, if the flow is deployed and not started": "1",
      "In addition, if one with more than 200 messages has cancelled, discarded or abandoned ones, or new ones may have arrived during the call":
        "3",
      "In addition, if one with more than 200 messages has more than 20 in process": "1",
      "In addition, if the messages read so far don't reach back to the last success, for each of FAILED, ESCALATED and RETRY with more than 100 messages":
        "1",
      "In addition, if SAP's log has no end for some messages, for each of FAILED, ESCALATED and RETRY with more than 100 of them, and for COMPLETED with more than 20":
        "1 or 2",
      "In addition, for each of RETRY and PROCESSING with exactly 20 messages from before the window": "1",
      "In addition, with `customHeader` in `messageFilter`, if any message fits": "1",
      ...STATE_REQUEST,
    },
    handler: async (args, ctx) => {
      const { client } = ctx;
      const { messageFilter: only } = args;
      const window = timeWindow(args);
      const ofFlow = odataAnd(odataEq("IntegrationFlowName", args.integrationFlowId), filterClauses(only));

      const [deployment, external, messages] = await Promise.all([
        deploymentOf(client, args.integrationFlowId),
        externalLogging(ctx),
        selectMessages(client, { filter: odataAnd(ofFlow, window.filter), only }),
      ]);
      const [completed, failed, escalated, retry, processing] = await Promise.all([
        messages.inStatus("COMPLETED", NEW_SAMPLE),
        messages.inStatus("FAILED", LEVEL_SAMPLE),
        messages.inStatus("ESCALATED", LEVEL_SAMPLE),
        messages.inStatus("RETRY", LEVEL_SAMPLE),
        // Those in process may have no end yet.
        messages.inStatus("PROCESSING", NEW_SAMPLE, "LogStart desc"),
      ]);
      const five = [completed, failed, escalated, retry, processing];
      const counted = sum(five);
      // `counted` can have a message that arrived meanwhile, or one twice. Neither may hide one in another status.
      const others =
        messages.total > counted ||
        messages.items.some(({ Status }) => OTHERS.includes(Status ?? "")) ||
        five.some(({ items }) => items.some(messages.mayBeNew))
          ? await Promise.all(OTHERS.map((status) => messages.inStatus(status, 1)))
          : [];
      const [cancelled, discarded, abandoned] = others.map((found) => found.total);
      const total = Math.max(messages.total, counted + sum(others));

      const errors = { FAILED: failed, ESCALATED: escalated, RETRY: retry };
      const newestIn = async (status: ErrorStatus) => {
        const message = await messages.newestIn(status, errors[status]);
        return message ? [{ status, message }] : [];
      };
      const [lastCompleted, ...found] = await Promise.all([
        messages.newestIn("COMPLETED", completed),
        ...MPL_ERROR_STATUSES.map(newestIn),
      ]);
      const newestOfEach = found.flat();
      // The newest of a status can be missing in its list, and what follows from its log level needs a reason.
      const withError = [
        ...MPL_ERROR_STATUSES.flatMap((status) => errors[status].items),
        ...newestOfEach.map(({ message }) => message),
      ];
      const logLevels = logLevelsOf(withError);
      const counts = { failed: failed.total, withError: sum(Object.values(errors)), total };
      const { rate, note } = failureRate({ ...counts, logLevels });

      // The latest message in the most serious status explains the verdict; the newest error says how old it is.
      const [latest] = newestOfEach;
      const [error, outcomes, oldestProcessing] = await Promise.all([
        latest && messageError(client, latest.message),
        lastOutcomes(messages, { completed, lastCompleted, errors, newestOfEach, withError, rate }),
        oldestOf(messages, processing),
      ]);
      // After everything that the report needs: these requests can't take a place or a pause from it.
      const { older, notes } = await olderUnfinished(client, { filter: ofFlow, only }, window.from, messages.total > 0);

      const result = {
        integrationFlow: args.integrationFlowId,
        verdict: verdictOf({ deployment, total, withError: counts.withError, rate }),
        deployment: deployment ?? { status: "NOT_DEPLOYED" },
        window: describeWindow(window),
        messages: {
          completed: completed.total,
          failed: failed.total,
          retry: retry.total,
          escalated: escalated.total,
          processing: processing.total,
          ...(total > counted && { other: total - counted, cancelled, discarded, abandoned }),
          total,
        },
        failureRate: rate,
        ...(latest && {
          lastFailure: compact({
            messageGuid: latest.message.MessageGuid,
            status: latest.status,
            at: iso(endOf(latest.message)),
            applicationMessageId: latest.message.ApplicationMessageId,
            error: error?.text,
            fingerprint: error?.fingerprint,
            fingerprintFormat: error && ERROR_FINGERPRINT,
          }),
        }),
        ...outcomes,
        ...(oldestProcessing && { oldestProcessing }),
        olderUnfinished: older,
        basis: withNotes(describeBasis({ window, externalLogging: external, logLevels, note, only }), notes),
      };
      return ctx.ok(result, { structured: health(result) });
    },
  }),
];
