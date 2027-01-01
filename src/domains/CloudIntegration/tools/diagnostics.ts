/**
 * src/domains/CloudIntegration/tools/diagnostics.ts
 *
 * Diagnostic tools about messages, which answer an operations question with a short, structured
 * result instead of raw OData: sap_cpi_find_messages_by_business_key and sap_cpi_summarize_failures
 * (sap_cpi_get_process_health is in process-health.ts). They only read, and each result says in `basis`
 * what it rests on, because SAP's log doesn't hold every message on every tenant.
 *
 * Message bodies are never fetched. Error texts are shortened and query strings in them masked.
 */

import { sapObject } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import type { SapClient } from "../../../core/apiClient.js";
import { defineTool, type ToolContext } from "../../../core/tools.js";
import { readCollection, type Collection } from "../../../core/odata-pages.js";
import { odataAnd, odataEq } from "../../../core/odata.js";
import {
  MPL_ERROR_STATUSES,
  MPL_FILTER_STATUSES,
  compact,
  countMessages,
  endOf,
  epochMs,
  flowOf,
  iso,
  newestFirst,
  summarizeMessage,
  type MplRecord,
} from "./diagnostics-support.js";
import { havingHeader } from "./custom-headers.js";
import { failureList, failureListOutput, messageList, messageListOutput } from "./diagnostics-output.js";
import { ERROR_FINGERPRINT } from "./error-fingerprint.js";
import { STATE_REQUEST, describeBasis, externalLogging, failureRate, logLevelsOf, withNotes } from "./message-basis.js";
import { messageError } from "./message-errors.js";
import { filterClauses, fitsProperties, messageFilterSchema, type MessageFilter } from "./message-filter.js";
import { findFirst, findMessages, selectMessages } from "./message-selection.js";
import { olderInRetry } from "./older-messages.js";
import { withRelated, type Followed } from "./related-messages.js";
import { describeWindow, fromSchema, sinceHoursSchema, timeWindow, toSchema } from "./time-window.js";

/** Hits of a custom header search that are read, and how many SAP is asked for at a time. */
const MAX_HEADER_HITS = 500;
const HITS_PER_REQUEST = 100;
/** Messages per integration flow whose error text is read. */
const ERRORS_PER_FLOW = 3;
/** Integration flows a summary lists. */
const MAX_FLOWS = 20;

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

/**
 * The messages with the custom header of the filter as well. SAP documents one custom header for a query, and the
 * search took that, so the properties of each message are read.
 */
async function withHeader(client: SapClient, logs: readonly MplRecord[], only: MessageFilter | undefined) {
  const { fitting, lookedAt } = await havingHeader(client, logs, only);
  const all = lookedAt === logs.length;
  const note = `Of the ${logs.length} messages with this key, the latest ${lookedAt} were looked at for the custom header of messageFilter.`;
  return { logs: fitting, notes: all ? [] : [note], all };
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

/** Messages grouped by integration flow, the most affected flow first, and the latest message of each status first. */
function groupByFlow(messages: Readonly<Record<(typeof MPL_ERROR_STATUSES)[number], readonly MplRecord[]>>) {
  const groups = new Map<string, FlowMessages>();
  for (const status of MPL_ERROR_STATUSES) {
    // SAP doesn't say where a message without an end stands in its list.
    for (const item of [...messages[status]].sort(newestFirst)) {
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
        fingerprintFormat: ERROR_FINGERPRINT,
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
          "Also list, for each message found, the other messages with the same correlation ID in time order, and for those that failed the error text with its fingerprint. Use it when a document may have failed in a later flow than the one that logged its key",
        ),
      messageFilter: messageFilterSchema,
    },
    outputSchema: messageListOutput,
    identifiers: { integrationFlowId: sapObject.flow },
    sapRequests: {
      "By an ID": "1",
      "By a custom header property, depending on the number of hits": "1 to 5",
      "In addition, for a search by an ID that finds exactly `top` messages": "1",
      "In addition, with `customHeader` in `messageFilter`, for a search by an ID that finds any message": "1",
      "In addition, with `customHeader` in `messageFilter`, for a search by a custom header property, for each message that has the key (up to 50)":
        "1",
      "In addition, with `includeRelated`, for each correlation ID of the messages found (up to 10)": "1",
      "In addition, with `includeRelated` and `customHeader` in `messageFilter`, for each related message that fits the rest of it (up to 50)":
        "1",
      "In addition, with `includeRelated`, for each message with an error (up to 20)": "1",
      ...STATE_REQUEST,
    },
    handler: async (args, ctx) => {
      const window = timeWindow(args);
      const { searchIn: searchedIn, messageFilter: only } = args;
      const describe = async (logs: readonly MplRecord[]): Promise<Followed> =>
        args.includeRelated
          ? withRelated(ctx.client, logs, only)
          : { messages: logs.map(summarizeMessage), complete: true, notes: [] };

      if (searchedIn === "custom_header") {
        if (!args.headerName) {
          return ctx.fail("INVALID_REQUEST", "headerName is required when searchIn is custom_header");
        }
        // SAP searches the properties; flow, status, time and filter are applied to the logs of the hits.
        const [hits, external] = await Promise.all([
          headerHits(ctx.client, args.headerName, args.key),
          externalLogging(ctx),
        ]);
        const start = (log: MplRecord) => epochMs(log.LogStart) ?? 0;
        const candidates = messagesOf(hits.items)
          .filter((log) => !args.integrationFlowId || flowOf(log) === args.integrationFlowId)
          .filter((log) => !args.status || log.Status === args.status)
          .filter((log) => !window.from || start(log) >= window.from.getTime())
          .filter((log) => !args.to || start(log) < window.to.getTime())
          .filter((log) => fitsProperties(log, only))
          .sort((a, b) => start(b) - start(a));
        const { logs, all, notes: skipped } = await withHeader(ctx.client, candidates, only);
        const { messages, complete, notes } = await describe(logs.slice(0, args.top));
        const basis = describeBasis({ window, externalLogging: external, nothingFound: logs.length === 0, only });
        const result = {
          searchedIn,
          headerName: args.headerName,
          key: args.key,
          found: logs.length,
          messages,
          hitsRead: hits.items.length,
          complete: complete && hits.complete && all && logs.length <= args.top,
          basis: withNotes(basis, [...skipped, ...notes]),
        };
        return ctx.ok(result, { structured: messageList({ ...result, counted: hits.complete && all }) });
      }

      const property = {
        application_message_id: "ApplicationMessageId",
        correlation_id: "CorrelationId",
        message_guid: "MessageGuid",
      }[searchedIn];
      const filter = odataAnd(
        odataEq(property, args.key),
        args.integrationFlowId && odataEq("IntegrationFlowName", args.integrationFlowId),
        args.status && odataEq("Status", args.status),
        filterClauses(only),
        window.filter,
      );
      const [found, external] = await Promise.all([
        findFirst(ctx.client, { filter, only }, args.top, { order: "LogStart desc" }),
        externalLogging(ctx),
      ]);
      const { messages, complete, notes } = await describe(found.items);
      const basis = describeBasis({ window, externalLogging: external, nothingFound: found.total === 0, only });
      const result = {
        searchedIn,
        key: args.key,
        found: found.total,
        messages,
        complete: complete && found.complete,
        basis: withNotes(basis, notes),
      };
      return ctx.ok(result, { structured: messageList({ ...result, counted: true }) });
    },
  }),

  defineTool({
    name: "sap_cpi_summarize_failures",
    description:
      "Summarize the messages with errors in a time window: how many failed, were escalated or are being retried, the failure rate, and per integration flow the counts, first and last failure and the distinct errors of the latest messages, each with a fingerprint that stays the same for the same error. Use it to answer 'what is failing and why' in one call. All of this goes by the messages that started in the window; how many older ones SAP still tries again comes with it, and the error of the oldest. `basis` says when SAP's log can't carry the numbers.",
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
        .describe(
          "Integration flows, most affected first, for which error texts are fetched (0-10). With 0 none is, also not that of an older message",
        ),
      messageFilter: messageFilterSchema,
    },
    outputSchema: failureListOutput,
    identifiers: { integrationFlowId: sapObject.flow },
    sapRequests: {
      "One integration flow with at most 200 messages in the window": "2",
      "One with more messages, or all integration flows": "5",
      "All integration flows with a `messageFilter`": "as for one flow",
      "In addition, with exactly 20 messages in RETRY from before the window": "1",
      "In addition, with any message in RETRY from before the window, unless `errorSamples` is 0": "1",
      "In addition, with `customHeader` in `messageFilter`, if any message fits": "1",
      "In addition, for all integration flows, for each status with exactly `maxMessages` messages": "1",
      "In addition, for each integration flow whose error texts are read, up to `errorSamples` (5 by default)":
        "1 to 3",
      ...STATE_REQUEST,
    },
    handler: async (args, ctx) => {
      const window = timeWindow(args);
      const { messageFilter: only } = args;
      const ofFlow = args.integrationFlowId && odataEq("IntegrationFlowName", args.integrationFlowId);
      const scope = { filter: odataAnd(window.filter, ofFlow, filterClauses(only)), only };
      // The messages of one flow or interface often fit into one list. Those of a tenant rarely do, so they are asked
      // for by status right away: SAP documents no "or" for this list.
      const selected = ofFlow || only ? await selectMessages(ctx.client, scope) : undefined;
      const latest = (status: string) =>
        selected?.inStatus(status, args.maxMessages) ??
        findMessages(ctx.client, { filter: odataAnd(odataEq("Status", status), scope.filter) }, args.maxMessages);
      const [failed, escalated, retry, allMessages, external] = await Promise.all([
        latest("FAILED"),
        latest("ESCALATED"),
        latest("RETRY"),
        selected ? selected.total : countMessages(ctx.client, scope),
        externalLogging(ctx),
      ]);

      const withError = failed.total + escalated.total + retry.total;
      const logLevels = logLevelsOf([...failed.items, ...escalated.items, ...retry.items]);
      const { rate, note } = failureRate({
        failed: failed.total,
        total: Math.max(allMessages, withError),
        withError,
        logLevels,
      });

      const ranked = groupByFlow({ FAILED: failed.items, ESCALATED: escalated.items, RETRY: retry.items });
      const byIntegrationFlow = [];
      for (const [index, flow] of ranked.slice(0, MAX_FLOWS).entries()) {
        byIntegrationFlow.push(await describeFlow(ctx, flow, index < args.errorSamples));
      }
      // After everything that the summary needs: these requests can't take a place or a pause from it.
      const { older, notes } = await olderInRetry(
        [ctx.client, { filter: odataAnd(ofFlow, filterClauses(only)), only }, window.from, allMessages > 0],
        { withError: args.errorSamples > 0 },
      );

      const result = {
        window: describeWindow(window),
        failed: failed.total,
        escalated: escalated.total,
        retry: retry.total,
        allMessages,
        failureRate: rate,
        analysed: failed.items.length,
        // False when SAP has more messages of a status than were analysed: the numbers per flow cover the latest.
        complete: failed.complete && escalated.complete && retry.complete,
        integrationFlowsWithFailures: ranked.filter((flow) => flow.FAILED.length > 0).length,
        integrationFlowsAffected: ranked.length,
        olderUnfinished: older,
        byIntegrationFlow,
        basis: withNotes(describeBasis({ window, externalLogging: external, logLevels, note, only }), notes),
      };
      return ctx.ok(result, { structured: failureList(result) });
    },
  }),
];
