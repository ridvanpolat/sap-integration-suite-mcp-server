/**
 * src/domains/CloudIntegration/tools/diagnostics.ts
 *
 * Diagnostic tools about messages, which answer an operations question with a short, structured
 * result instead of raw OData: sap_cpi_find_messages_by_business_key, sap_cpi_summarize_failures
 * and sap_cpi_get_process_health. All of them only read, and each result says in `basis` what it
 * rests on, because SAP's log doesn't hold every message on every tenant.
 *
 * Message bodies are never fetched. Error texts are shortened and query strings in them masked.
 */

import { sapObject } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import type { SapClient } from "../../../core/apiClient.js";
import { defineTool, type ToolContext } from "../../../core/tools.js";
import { readCollection, type Collection } from "../../../core/odata-pages.js";
import { odataAnd, odataEq, odataKey } from "../../../core/odata.js";
import {
  MPL,
  MPL_ERROR_STATUSES,
  MPL_FILTER_STATUSES,
  MPL_SELECT,
  MPL_STATUSES,
  TEXT_ACCEPT,
  compact,
  countMessages,
  epochMs,
  flowOf,
  isMissing,
  iso,
  latestMessages,
  summarizeMessage,
  type MplRecord,
} from "./diagnostics-support.js";
import {
  failureList,
  failureListOutput,
  health,
  healthOutput,
  messageList,
  messageListOutput,
} from "./diagnostics-output.js";
import { describeBasis, externalLogging, failureRate, logLevelsOf, withNotes } from "./message-basis.js";
import { errorExcerpt, messageError } from "./message-errors.js";
import { withRelated, type Followed } from "./related-messages.js";
import { describeWindow, fromSchema, sinceHoursSchema, timeWindow, toSchema } from "./time-window.js";

/** Hits of a custom header search that are read, and how many SAP is asked for at a time. */
const MAX_HEADER_HITS = 500;
const HITS_PER_REQUEST = 100;
/** Messages per integration flow whose error text is read. */
const ERRORS_PER_FLOW = 3;
/** Integration flows a summary lists. */
const MAX_FLOWS = 20;
/** Messages with an error whose log level is looked at in a health report. */
const LEVEL_SAMPLE = 100;

const endOf = (m: MplRecord | undefined) => epochMs(m?.LogEnd) ?? epochMs(m?.LogStart);
const newestFirst = (a: MplRecord, b: MplRecord) => (endOf(b) ?? 0) - (endOf(a) ?? 0);

// ---------------------------------------------------------------------------
// Search by custom header
// ---------------------------------------------------------------------------

interface HeaderHit {
  readonly Log?: MplRecord | null;
}

/** Hits of a custom header property, each with its log. */
async function headerHits(client: SapClient, name: string, value: string): Promise<Collection<HeaderHit>> {
  const items: HeaderHit[] = [];
  while (items.length < MAX_HEADER_HITS) {
    const page = await readCollection<HeaderHit>(client, "/api/v1/MessageProcessingLogCustomHeaderProperties", {
      $filter: odataAnd(odataEq("Name", name), odataEq("Value", value)),
      $expand: "Log",
      $top: HITS_PER_REQUEST,
      $skip: items.length > 0 ? items.length : undefined,
    });
    items.push(...page.items);
    if (page.items.length < HITS_PER_REQUEST) return { items, complete: page.complete };
  }
  return { items, complete: false };
}

/** The distinct messages of the hits: a message can carry the same property more than once. */
function messagesOf(hits: readonly HeaderHit[]): MplRecord[] {
  const byGuid = new Map<unknown, MplRecord>();
  for (const { Log: log } of hits) if (log && typeof log === "object") byGuid.set(log.MessageGuid ?? log, log);
  return [...byGuid.values()];
}

// ---------------------------------------------------------------------------
// Failures of one integration flow
// ---------------------------------------------------------------------------

interface FlowMessages {
  readonly flow: string;
  readonly name?: string;
  readonly packageId?: string;
  readonly FAILED: MplRecord[];
  readonly ESCALATED: MplRecord[];
  readonly RETRY: MplRecord[];
}

const affected = (f: FlowMessages) => f.FAILED.length + f.ESCALATED.length + f.RETRY.length;

/** Messages grouped by integration flow, the most affected flow first. */
function groupByFlow(messages: Readonly<Record<(typeof MPL_ERROR_STATUSES)[number], readonly MplRecord[]>>) {
  const groups = new Map<string, FlowMessages>();
  for (const status of MPL_ERROR_STATUSES) {
    for (const item of messages[status]) {
      const flow = flowOf(item);
      const group = groups.get(flow) ?? {
        flow,
        name: item.IntegrationArtifact?.Name ?? undefined,
        packageId: item.IntegrationArtifact?.PackageId ?? undefined,
        FAILED: [],
        ESCALATED: [],
        RETRY: [],
      };
      group[status].push(item);
      groups.set(flow, group);
    }
  }
  return [...groups.values()].sort((a, b) => affected(b) - affected(a) || b.FAILED.length - a.FAILED.length);
}

/** The distinct errors of a flow's latest messages; the latest failed message is always one of them. */
async function distinctErrors(ctx: ToolContext, flow: FlowMessages) {
  const latest = [...flow.FAILED, ...flow.ESCALATED, ...flow.RETRY].sort(newestFirst);
  const sample = [...new Set([...flow.FAILED.slice(0, 1), ...latest])].slice(0, ERRORS_PER_FLOW);
  const texts = await Promise.all(sample.map((message) => messageError(ctx.client, message)));
  const errors = new Map<string, { message: MplRecord; text: string; messages: number }>();
  for (const [index, error] of texts.entries()) {
    const message = sample[index];
    if (!error || !message) continue;
    const known = errors.get(error.fingerprint);
    if (known) known.messages += 1;
    else errors.set(error.fingerprint, { message, text: error.text, messages: 1 });
  }
  return {
    lastError: flow.FAILED.length > 0 ? texts[0]?.text : undefined,
    errors: [...errors].map(([fingerprint, { message, text, messages }]) =>
      compact({
        fingerprint,
        status: message.Status,
        messageGuid: message.MessageGuid,
        at: iso(endOf(message)),
        messages,
        error: text,
      }),
    ),
  };
}

async function describeFlow(ctx: ToolContext, flow: FlowMessages, withErrors: boolean) {
  const { lastError, errors } = withErrors ? await distinctErrors(ctx, flow) : { lastError: undefined, errors: [] };
  const times = flow.FAILED.map(endOf).filter((t) => t !== undefined);
  return compact({
    integrationFlow: flow.flow,
    name: flow.name !== flow.flow ? flow.name : undefined,
    packageId: flow.packageId,
    failed: flow.FAILED.length,
    escalated: flow.ESCALATED.length || undefined,
    retry: flow.RETRY.length || undefined,
    firstFailure: iso(times.length > 0 ? Math.min(...times) : undefined),
    lastFailure: iso(times.length > 0 ? Math.max(...times) : undefined),
    lastMessageGuid: flow.FAILED[0]?.MessageGuid,
    lastError,
    errors: errors.length > 0 ? errors : undefined,
  });
}

// ---------------------------------------------------------------------------
// Health of one integration flow
// ---------------------------------------------------------------------------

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

export const messageDiagnosticsTools = [
  defineTool({
    name: "sap_cpi_find_messages_by_business_key",
    description:
      "Find message processing logs by a business key: the application message ID, a correlation ID, a message GUID, or the value of a custom header property (for example an order number). Returns a short list with status, integration flow and timing; use it instead of building an OData filter. With includeRelated it follows the document into other integration flows. `basis` says when SAP's log can't show every message.",
    access: { level: "read" },
    inputSchema: {
      key: z.string().min(1).max(512).describe("The key value to look for, e.g. an order or document number"),
      searchIn: z
        .enum(["application_message_id", "correlation_id", "message_guid", "custom_header"])
        .optional()
        .default("application_message_id")
        .describe(
          "Where the key is stored: application_message_id (header SAP_ApplicationID, the default), correlation_id, message_guid, or custom_header (a custom header property written by the integration flow; needs headerName)",
        ),
      headerName: z
        .string()
        .min(1)
        .max(200)
        .optional()
        .describe("Name of the custom header property (required when searchIn is custom_header)"),
      integrationFlowId: z.string().optional().describe("Only messages of this integration flow (technical ID)"),
      status: z.enum(MPL_FILTER_STATUSES).optional().describe("Only messages with this status"),
      sinceHours: z
        .number()
        .int()
        .min(1)
        .max(720)
        .optional()
        .describe("Only messages that started within the last n hours (1-720); no time limit when omitted"),
      from: fromSchema,
      to: toSchema,
      top: z.number().int().min(1).max(50).optional().default(10).describe("Maximum messages to return (1-50)"),
      includeRelated: z
        .boolean()
        .optional()
        .default(false)
        .describe(
          "Also list, for each message found, the other messages with the same correlation ID in time order, and the error text of those that failed. Use it when a document may have failed in a later flow than the one that logged its key",
        ),
    },
    outputSchema: messageListOutput,
    identifiers: { integrationFlowId: sapObject.flow },
    handler: async (args, ctx) => {
      const window = timeWindow(args);
      const searchedIn = args.searchIn;
      const describe = async (logs: readonly MplRecord[]): Promise<Followed> =>
        args.includeRelated
          ? withRelated(ctx.client, logs)
          : { messages: logs.map(summarizeMessage), complete: true, notes: [] };

      if (searchedIn === "custom_header") {
        if (!args.headerName) {
          return ctx.fail("INVALID_REQUEST", "headerName is required when searchIn is custom_header");
        }
        // SAP searches the properties; flow, status and time are applied to the logs of the hits.
        const [hits, external] = await Promise.all([
          headerHits(ctx.client, args.headerName, args.key),
          externalLogging(ctx),
        ]);
        const start = (log: MplRecord) => epochMs(log.LogStart) ?? 0;
        const logs = messagesOf(hits.items)
          .filter((log) => !args.integrationFlowId || flowOf(log) === args.integrationFlowId)
          .filter((log) => !args.status || log.Status === args.status)
          .filter((log) => !window.from || start(log) >= window.from.getTime())
          .filter((log) => !args.to || start(log) < window.to.getTime())
          .sort((a, b) => start(b) - start(a));
        const { messages, complete, notes } = await describe(logs.slice(0, args.top));
        const basis = describeBasis({ window, externalLogging: external, nothingFound: logs.length === 0 });
        const result = {
          searchedIn,
          headerName: args.headerName,
          key: args.key,
          found: logs.length,
          messages,
          hitsRead: hits.items.length,
          complete: complete && hits.complete && logs.length <= args.top,
          basis: withNotes(basis, notes),
        };
        return ctx.ok(result, { structured: messageList({ ...result, counted: hits.complete }) });
      }

      const property = {
        application_message_id: "ApplicationMessageId",
        correlation_id: "CorrelationId",
        message_guid: "MessageGuid",
      }[searchedIn];
      const [page, external] = await Promise.all([
        readCollection<MplRecord>(ctx.client, MPL, {
          $filter: odataAnd(
            odataEq(property, args.key),
            args.integrationFlowId && odataEq("IntegrationFlowName", args.integrationFlowId),
            args.status && odataEq("Status", args.status),
            window.filter,
          ),
          $orderby: "LogStart desc",
          $top: args.top,
          $inlinecount: "allpages",
          $select: MPL_SELECT,
        }),
        externalLogging(ctx),
      ]);
      const { messages, complete, notes } = await describe(page.items);
      const found = page.total ?? messages.length;
      const basis = describeBasis({ window, externalLogging: external, nothingFound: found === 0 });
      const result = {
        searchedIn,
        key: args.key,
        found,
        messages,
        complete: complete && page.complete && found <= messages.length,
        basis: withNotes(basis, notes),
      };
      const counted = page.total !== undefined || page.complete;
      return ctx.ok(result, { structured: messageList({ ...result, counted }) });
    },
  }),

  defineTool({
    name: "sap_cpi_summarize_failures",
    description:
      "Summarize the messages with errors in a time window: how many failed, were escalated or are being retried, the failure rate, and per integration flow the counts, first and last failure and the distinct errors of the latest messages, each with a fingerprint that stays the same for the same error. Use it to answer 'what is failing and why' in one call. `basis` says when SAP's log can't carry the numbers.",
    access: { level: "read" },
    inputSchema: {
      sinceHours: sinceHoursSchema,
      from: fromSchema,
      to: toSchema,
      integrationFlowId: z.string().optional().describe("Only this integration flow (technical ID)"),
      maxMessages: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .default(200)
        .describe("Most recent messages to analyse, per status (1-1000, defaults to 200)"),
      errorSamples: z
        .number()
        .int()
        .min(0)
        .max(10)
        .optional()
        .default(5)
        .describe("Integration flows, most affected first, for which error texts are fetched (0-10)"),
    },
    outputSchema: failureListOutput,
    identifiers: { integrationFlowId: sapObject.flow },
    handler: async (args, ctx) => {
      const window = timeWindow(args);
      const scope = odataAnd(
        window.filter,
        args.integrationFlowId && odataEq("IntegrationFlowName", args.integrationFlowId),
      );
      // One request per status: SAP documents no "or" for this list.
      const latest = (status: string) =>
        latestMessages(ctx.client, odataAnd(odataEq("Status", status), scope), args.maxMessages);
      const [failed, escalated, retry, allMessages, external] = await Promise.all([
        latest("FAILED"),
        latest("ESCALATED"),
        latest("RETRY"),
        countMessages(ctx.client, scope),
        externalLogging(ctx),
      ]);

      const count = ({ total, items }: Collection<MplRecord>) => total ?? items.length;
      const withError = count(failed) + count(escalated) + count(retry);
      const logLevels = logLevelsOf([...failed.items, ...escalated.items, ...retry.items]);
      const { rate, note } = failureRate({
        failed: count(failed),
        total: Math.max(allMessages, withError),
        withError,
        logLevels,
      });

      const ranked = groupByFlow({ FAILED: failed.items, ESCALATED: escalated.items, RETRY: retry.items });
      const byIntegrationFlow = [];
      for (const [index, flow] of ranked.slice(0, MAX_FLOWS).entries()) {
        byIntegrationFlow.push(await describeFlow(ctx, flow, index < args.errorSamples));
      }

      const result = {
        window: describeWindow(window),
        failed: count(failed),
        escalated: count(escalated),
        retry: count(retry),
        allMessages,
        failureRate: rate,
        analysed: failed.items.length,
        // False when SAP has more messages of a status than were analysed: the numbers per flow cover the latest.
        complete: failed.complete && escalated.complete && retry.complete,
        integrationFlowsWithFailures: ranked.filter((flow) => flow.FAILED.length > 0).length,
        integrationFlowsAffected: ranked.length,
        byIntegrationFlow,
        basis: describeBasis({ window, externalLogging: external, logLevels, note }),
      };
      return ctx.ok(result, { structured: failureList(result) });
    },
  }),

  defineTool({
    name: "sap_cpi_get_process_health",
    description:
      "Health of one integration flow: deployment status, message counts by status for a time window, failure rate, the latest message with an error and its text, and a verdict (healthy, degraded, failing, no_messages, not_deployed). `basis` says what the verdict rests on, and why there is no failure rate when SAP's log can't carry one.",
    access: { level: "read" },
    inputSchema: {
      integrationFlowId: z.string().min(1).describe("Technical ID of the integration flow"),
      sinceHours: sinceHoursSchema,
      from: fromSchema,
      to: toSchema,
    },
    outputSchema: healthOutput,
    identifiers: { integrationFlowId: sapObject.flow },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const window = timeWindow(args);
      const scope = odataAnd(odataEq("IntegrationFlowName", args.integrationFlowId), window.filter);
      const inStatus = (status: string) => odataAnd(odataEq("Status", status), scope);

      const [deployment, external, all, ...counts] = await Promise.all([
        deploymentOf(client, args.integrationFlowId),
        externalLogging(ctx),
        countMessages(client, scope),
        ...MPL_STATUSES.map((status) => countMessages(client, inStatus(status))),
      ]);
      const countOf = (status: (typeof MPL_STATUSES)[number]) => counts[MPL_STATUSES.indexOf(status)] ?? 0;
      const counted = counts.reduce((sum, count) => sum + count, 0);
      // Messages in a status that is not counted one by one (cancelled, discarded, abandoned).
      const total = Math.max(all, counted);

      const present = MPL_ERROR_STATUSES.filter((status) => countOf(status) > 0);
      const samples = await Promise.all(
        present.map((status) => latestMessages(client, inStatus(status), LEVEL_SAMPLE)),
      );
      const logLevels = logLevelsOf(samples.flatMap((sample) => sample.items));
      const withError = present.reduce((sum, status) => sum + countOf(status), 0);
      const { rate, note } = failureRate({ failed: countOf("FAILED"), total, withError, logLevels });

      // The latest message in the most serious status explains the verdict.
      const latest = samples[0]?.items[0];
      const error = latest && (await messageError(client, latest));
      const lastFailure =
        latest &&
        compact({
          messageGuid: latest.MessageGuid,
          status: present[0],
          at: iso(endOf(latest)),
          applicationMessageId: latest.ApplicationMessageId,
          error: error?.text,
          fingerprint: error?.fingerprint,
        });

      const result = {
        integrationFlow: args.integrationFlowId,
        verdict: verdictOf({ deployment, total, withError, rate }),
        deployment: deployment ?? { status: "NOT_DEPLOYED" },
        window: describeWindow(window),
        messages: {
          completed: countOf("COMPLETED"),
          failed: countOf("FAILED"),
          retry: countOf("RETRY"),
          escalated: countOf("ESCALATED"),
          processing: countOf("PROCESSING"),
          ...(total > counted ? { other: total - counted } : {}),
          total,
        },
        failureRate: rate,
        ...(lastFailure && { lastFailure }),
        basis: describeBasis({ window, externalLogging: external, logLevels, note }),
      };
      return ctx.ok(result, { structured: health(result) });
    },
  }),
];
