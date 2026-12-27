/**
 * src/domains/CloudIntegration/tools/process-health.ts
 *
 * sap_cpi_get_process_health: whether one integration flow is deployed and works, what became of its
 * messages, and when it last failed and last succeeded. Reads specs/CloudIntegration/IntegrationContent.yaml
 * and MessageProcessingLogs.yaml.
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
} from "./diagnostics-support.js";
import { ERROR_FINGERPRINT } from "./error-fingerprint.js";
import {
  STATE_REQUEST,
  describeBasis,
  externalLogging,
  failureRate,
  keepsSuccesses,
  logLevelsOf,
} from "./message-basis.js";
import { errorExcerpt, messageError } from "./message-errors.js";
import { selectMessages, type Found } from "./message-selection.js";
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

const sum = (found: readonly Found[]) => found.reduce((all, { total }) => all + total, 0);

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

export const processHealthTools = [
  defineTool({
    name: "sap_cpi_get_process_health",
    description:
      "Health of one integration flow: deployment status, message counts by status for a time window, failure rate, the latest message with an error and its text, how many messages completed since the newest error, when one last completed, and a verdict (healthy, degraded, failing, no_messages, not_deployed). `basis` says what the verdict rests on, and why there is no failure rate when SAP's log can't carry one.",
    access: { level: "read" },
    inputSchema: {
      integrationFlowId: z.string().min(1).describe("Technical ID of the integration flow"),
      sinceHours: sinceHoursSchema,
      from: fromSchema,
      to: toSchema,
    },
    outputSchema: healthOutput,
    identifiers: { integrationFlowId: sapObject.flow },
    sapRequests: {
      "A flow with at most 200 messages in the window, none with an error": "2",
      "A flow with at most 200 messages in the window, some with an error": "3",
      "A flow with more messages, none with an error": "7",
      "A flow with more messages, the newest error among the latest 200": "8",
      "A flow with more messages, the newest error before the latest 200": "9",
      "In addition, if the flow is deployed and not started": "1",
      "In addition, if one with more than 200 messages has cancelled, discarded or abandoned ones, or new ones may have arrived during the call":
        "3",
      "In addition, if SAP's log has no end for messages with an error, for each of FAILED, ESCALATED and RETRY with more than 100 of them":
        "1",
      ...STATE_REQUEST,
    },
    handler: async (args, ctx) => {
      const { client } = ctx;
      const window = timeWindow(args);
      const scope = odataAnd(odataEq("IntegrationFlowName", args.integrationFlowId), window.filter);

      const [deployment, external, messages] = await Promise.all([
        deploymentOf(client, args.integrationFlowId),
        externalLogging(ctx),
        selectMessages(client, scope),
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
      const withError = failed.total + escalated.total + retry.total;
      const logLevels = logLevelsOf(MPL_ERROR_STATUSES.flatMap((status) => errors[status].items));
      const { rate, note } = failureRate({ failed: failed.total, total, withError, logLevels });

      const newestIn = async (status: (typeof MPL_ERROR_STATUSES)[number]) => {
        const message = await messages.newestIn(status, errors[status]);
        return message ? [{ status, message }] : [];
      };
      const newestOfEach = (await Promise.all(MPL_ERROR_STATUSES.map(newestIn))).flat();
      // The latest message in the most serious status explains the verdict; the newest error says how old it is.
      const [latest] = newestOfEach;
      const [newest] = [...newestOfEach].sort((a, b) => newestFirst(a.message, b.message));
      // Where the log keeps failures only, "0 completed since" and an old last success would read as an outage.
      const successesKept = !newest || keepsSuccesses(newest.message, rate);
      const [error, completedSince] = await Promise.all([
        latest && messageError(client, latest.message),
        newest && successesKept ? messages.completedAfter(newest.message, completed.items) : null,
      ]);
      const [lastCompleted] = completed.items;
      const isLast = successesKept || (endOf(lastCompleted) ?? 0) > (endOf(newest?.message) ?? 0);

      const result = {
        integrationFlow: args.integrationFlowId,
        verdict: verdictOf({ deployment, total, withError, rate }),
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
        ...(newest && {
          newestError: {
            messageGuid: newest.message.MessageGuid ?? undefined,
            status: newest.status,
            at: iso(endOf(newest.message)),
            completedSince,
          },
        }),
        ...(lastCompleted && isLast && { lastCompleted: iso(endOf(lastCompleted)) }),
        basis: describeBasis({ window, externalLogging: external, logLevels, note }),
      };
      return ctx.ok(result, { structured: health(result) });
    },
  }),
];
