/**
 * src/domains/CloudIntegration/tools/diagnostics.ts
 *
 * Diagnostic tools about messages, which answer an operations question with a short, structured
 * result instead of raw OData: sap_cpi_find_messages_by_business_key, sap_cpi_summarize_failures
 * and sap_cpi_get_process_health. All of them only read.
 *
 * Message bodies are never fetched. Error texts are shortened and query strings in them masked.
 */

import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { odataAnd, odataDateCompare, odataEq, odataKey } from "../../../core/odata.js";
import {
  ERROR_TEXT_CHARS,
  HOUR_MS,
  MPL,
  MPL_FILTER_STATUSES,
  MPL_SELECT,
  MPL_STATUSES,
  TEXT_ACCEPT,
  compact,
  countMessages,
  epochMs,
  errorText,
  fetchPage,
  flowOf,
  isMissing,
  iso,
  shorten,
  sinceHoursSchema,
  summarizeMessage,
  type MplRecord,
} from "./diagnostics-support.js";

export const messageDiagnosticsTools = [
  defineTool({
    name: "sap_cpi_find_messages_by_business_key",
    description:
      "Find message processing logs by a business key: the application message ID, a correlation ID, a message GUID, or the value of a custom header property (for example an order number). Returns a short list with status, integration flow and timing; use it instead of building an OData filter.",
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
      top: z.number().int().min(1).max(50).optional().default(10).describe("Maximum messages to return (1-50)"),
    },
    handler: async (args, ctx) => {
      const since = args.sinceHours ? new Date(Date.now() - args.sinceHours * HOUR_MS) : undefined;
      const searchedIn = args.searchIn;

      if (searchedIn === "custom_header") {
        if (!args.headerName) {
          return ctx.fail("INVALID_REQUEST", "headerName is required when searchIn is custom_header");
        }
        // The property collection is searched and each hit brings its log along.
        const page = await fetchPage<{ Log?: MplRecord | null }>(
          ctx.client,
          "/api/v1/MessageProcessingLogCustomHeaderProperties",
          {
            $filter: odataAnd(odataEq("Name", args.headerName), odataEq("Value", args.key)),
            $expand: "Log",
            $top: 50,
          },
        );
        const sinceMs = since?.getTime();
        const logs = page.items
          .map((item) => item.Log)
          .filter((log): log is MplRecord => Boolean(log && typeof log === "object"))
          .filter((log) => !args.integrationFlowId || flowOf(log) === args.integrationFlowId)
          .filter((log) => !args.status || log.Status === args.status)
          .filter((log) => sinceMs === undefined || (epochMs(log.LogStart) ?? 0) >= sinceMs)
          .sort((a, b) => (epochMs(b.LogStart) ?? 0) - (epochMs(a.LogStart) ?? 0));
        return ctx.ok({
          searchedIn,
          headerName: args.headerName,
          key: args.key,
          found: logs.length,
          messages: logs.slice(0, args.top).map(summarizeMessage),
          // Flow, status and time are applied to the first 50 hits of the header search.
          complete: page.items.length < 50,
        });
      }

      const property = {
        application_message_id: "ApplicationMessageId",
        correlation_id: "CorrelationId",
        message_guid: "MessageGuid",
      }[searchedIn];
      const page = await fetchPage<MplRecord>(ctx.client, MPL, {
        $filter: odataAnd(
          odataEq(property, args.key),
          args.integrationFlowId && odataEq("IntegrationFlowName", args.integrationFlowId),
          args.status && odataEq("Status", args.status),
          since && odataDateCompare("LogStart", "ge", since),
        ),
        $orderby: "LogStart desc",
        $top: args.top,
        $inlinecount: "allpages",
        $select: MPL_SELECT,
      });
      const messages = page.items.slice(0, args.top).map(summarizeMessage);
      const found = page.total ?? page.items.length;
      return ctx.ok({ searchedIn, key: args.key, found, messages, complete: found <= messages.length });
    },
  }),

  defineTool({
    name: "sap_cpi_summarize_failures",
    description:
      "Summarize failed messages of a time window: totals, failure rate, and per integration flow the number of failures, first and last failure and the latest error text. Use it to answer 'what is failing and why' in one call.",
    access: { level: "read" },
    inputSchema: {
      sinceHours: sinceHoursSchema,
      integrationFlowId: z.string().optional().describe("Only this integration flow (technical ID)"),
      maxMessages: z
        .number()
        .int()
        .min(1)
        .max(1000)
        .optional()
        .default(200)
        .describe("Most recent failed messages to analyse (1-1000, defaults to 200)"),
      errorSamples: z
        .number()
        .int()
        .min(0)
        .max(10)
        .optional()
        .default(5)
        .describe("Integration flows, most failures first, for which the latest error text is fetched (0-10)"),
    },
    handler: async (args, ctx) => {
      const to = new Date();
      const from = new Date(to.getTime() - args.sinceHours * HOUR_MS);
      const scope = odataAnd(
        odataDateCompare("LogStart", "ge", from),
        args.integrationFlowId && odataEq("IntegrationFlowName", args.integrationFlowId),
      );
      const failedFilter = odataAnd(odataEq("Status", "FAILED"), scope);

      const failures: MplRecord[] = [];
      let failed: number | undefined;
      const pageSize = 100;
      while (failures.length < args.maxMessages) {
        const page = await fetchPage<MplRecord>(ctx.client, MPL, {
          $filter: failedFilter,
          $orderby: "LogEnd desc",
          $top: Math.min(pageSize, args.maxMessages - failures.length),
          $skip: failures.length > 0 ? failures.length : undefined,
          $inlinecount: failures.length === 0 ? "allpages" : undefined,
          $select: MPL_SELECT,
        });
        failed ??= page.total;
        failures.push(...page.items);
        if (page.items.length < pageSize || (failed !== undefined && failures.length >= failed)) break;
      }
      failed ??= failures.length;
      const allMessages = await countMessages(ctx.client, scope);

      const groups = new Map<string, { flow: string; name?: string; packageId?: string; items: MplRecord[] }>();
      for (const item of failures) {
        const flow = flowOf(item);
        const group = groups.get(flow) ?? {
          flow,
          name: item.IntegrationArtifact?.Name ?? undefined,
          packageId: item.IntegrationArtifact?.PackageId ?? undefined,
          items: [],
        };
        group.items.push(item);
        groups.set(flow, group);
      }
      const ranked = [...groups.values()].sort((a, b) => b.items.length - a.items.length);
      const byIntegrationFlow = [];
      for (const [index, group] of ranked.slice(0, 20).entries()) {
        const times = group.items.map((m) => epochMs(m.LogEnd) ?? epochMs(m.LogStart)).filter((t) => t !== undefined);
        const latest = group.items[0];
        const lastMessageGuid = latest?.MessageGuid ?? undefined;
        byIntegrationFlow.push(
          compact({
            integrationFlow: group.flow,
            name: group.name !== group.flow ? group.name : undefined,
            packageId: group.packageId,
            failed: group.items.length,
            firstFailure: iso(times.length > 0 ? Math.min(...times) : undefined),
            lastFailure: iso(times.length > 0 ? Math.max(...times) : undefined),
            lastMessageGuid,
            lastError:
              index < args.errorSamples && lastMessageGuid ? await errorText(ctx.client, lastMessageGuid) : undefined,
          }),
        );
      }

      return ctx.ok(
        compact({
          window: { from: from.toISOString(), to: to.toISOString(), hours: args.sinceHours },
          failed,
          allMessages,
          failureRate: allMessages ? Math.round((failed / allMessages) * 10_000) / 10_000 : undefined,
          analysed: failures.length,
          // False when more messages failed than were analysed: the per-flow numbers cover the latest ones.
          complete: failures.length >= failed,
          integrationFlowsWithFailures: ranked.length,
          byIntegrationFlow,
        }),
      );
    },
  }),

  defineTool({
    name: "sap_cpi_get_process_health",
    description:
      "Health of one integration flow: deployment status, message counts by status for a time window, failure rate, the latest failure with its error text, and a verdict (healthy, degraded, failing, not_deployed).",
    access: { level: "read" },
    inputSchema: {
      integrationFlowId: z.string().min(1).describe("Technical ID of the integration flow"),
      sinceHours: sinceHoursSchema,
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const to = new Date();
      const from = new Date(to.getTime() - args.sinceHours * HOUR_MS);
      const key = odataKey(args.integrationFlowId);

      let deployment: Record<string, unknown> | undefined;
      try {
        const res = await client.get<Record<string, unknown>>(`/api/v1/IntegrationRuntimeArtifacts${key}`);
        deployment = res.data;
      } catch (err) {
        if (!isMissing(err)) throw err;
      }
      const deploymentStatus = typeof deployment?.["Status"] === "string" ? deployment["Status"] : undefined;
      let deploymentError: string | undefined;
      if (deployment && deploymentStatus !== "STARTED") {
        try {
          const res = await client.get<unknown>(
            `/api/v1/IntegrationRuntimeArtifacts${key}/ErrorInformation/$value`,
            undefined,
            TEXT_ACCEPT,
          );
          const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data ?? "");
          deploymentError = text.length > 2 ? shorten(text, ERROR_TEXT_CHARS) : undefined;
        } catch (err) {
          if (!isMissing(err)) throw err;
        }
      }

      const scope = odataAnd(
        odataEq("IntegrationFlowName", args.integrationFlowId),
        odataDateCompare("LogStart", "ge", from),
      );
      const [all, ...counts] = await Promise.all([
        countMessages(client, scope),
        ...MPL_STATUSES.map(async (status) => {
          const count = await countMessages(client, odataAnd(odataEq("Status", status), scope));
          return [status.toLowerCase(), count ?? 0] as const;
        }),
      ]);
      const messages: Record<string, number> = Object.fromEntries(counts);
      const counted = counts.reduce((sum, [, count]) => sum + count, 0);
      // Messages in a status that is not counted one by one (cancelled, discarded, abandoned).
      const total = Math.max(all ?? 0, counted);
      if (total > counted) messages["other"] = total - counted;
      const failedCount = messages["failed"] ?? 0;
      const failureRate = total > 0 ? Math.round((failedCount / total) * 10_000) / 10_000 : 0;

      let lastFailure: Record<string, unknown> | undefined;
      if (failedCount > 0) {
        const page = await fetchPage<MplRecord>(client, MPL, {
          $filter: odataAnd(odataEq("Status", "FAILED"), scope),
          $orderby: "LogEnd desc",
          $top: 1,
          $select: MPL_SELECT,
        });
        const latest = page.items[0];
        if (latest?.MessageGuid) {
          lastFailure = compact({
            messageGuid: latest.MessageGuid,
            at: iso(epochMs(latest.LogEnd) ?? epochMs(latest.LogStart)),
            applicationMessageId: latest.ApplicationMessageId,
            error: await errorText(client, latest.MessageGuid),
          });
        }
      }

      let verdict: "healthy" | "degraded" | "failing" | "not_deployed";
      if (!deployment) verdict = "not_deployed";
      else if (deploymentStatus !== "STARTED" || (total > 0 && failureRate >= 0.5)) verdict = "failing";
      else verdict = failedCount > 0 || (messages["escalated"] ?? 0) > 0 ? "degraded" : "healthy";

      return ctx.ok(
        compact({
          integrationFlow: args.integrationFlowId,
          verdict,
          deployment: deployment
            ? compact({
                status: deploymentStatus,
                version: deployment["Version"],
                type: deployment["Type"],
                deployedBy: deployment["DeployedBy"],
                deployedOn: iso(epochMs(deployment["DeployedOn"])),
                error: deploymentError,
              })
            : { status: "NOT_DEPLOYED" },
          window: { from: from.toISOString(), to: to.toISOString(), hours: args.sinceHours },
          messages: { ...messages, total },
          failureRate,
          lastFailure,
        }),
      );
    },
  }),
];
