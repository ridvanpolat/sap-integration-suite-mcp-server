/**
 * src/domains/CloudIntegration/tools/runtime.ts
 *
 * sap_cpi_manage_runtime_artifact, sap_cpi_get_message_processing_logs.
 */

import { sapObject, usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { odataAnd, odataEq, odataKey } from "../../../core/odata.js";
import { undeployState } from "./change-state.js";
import { MPL, TEXT_ACCEPT } from "./diagnostics-support.js";
import { errorExcerpt, errorInformation } from "./message-errors.js";
import { fromSchema, timeWindow, toSchema } from "./time-window.js";

/** The raw log tool shows more of an error text than a diagnosis does. */
const ERROR_HEAD_CHARS = 2_000;
const ERROR_TAIL_CHARS = 4_000;

/** SAP sends the deployment error as JSON text; anything else is returned as it came. */
function parsedText(data: unknown): unknown {
  if (typeof data !== "string") return data;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return data;
  }
}

export const runtimeTools = [
  defineTool({
    name: "sap_cpi_manage_runtime_artifact",
    description:
      "Monitor deployed runtime artifacts (iFlows) on worker nodes, view status, inspect runtime error details, or undeploy.",
    access: {
      field: "action",
      actions: { list: "read", get_status: "read", get_error_info: "read", undeploy: "destructive" },
    },
    changes: { undeploy: undeployState },
    idempotent: true,
    inputSchema: {
      action: z
        .enum(["list", "get_status", "get_error_info", "undeploy"])
        .describe("Runtime artifact management action"),
      artifactId: z
        .string()
        .optional()
        .describe("Technical ID of the runtime artifact (required for get_status, get_error_info, undeploy)"),
    },
    identifiers: { artifactId: usedBy({ action: ["get_status", "get_error_info", "undeploy"] }, sapObject.flow) },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "list") {
        const res = await client.get("/api/v1/IntegrationRuntimeArtifacts");
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.artifactId) {
        return ctx.fail("INVALID_REQUEST", `artifactId is required for action: ${String(args.action)}`);
      }

      const artKey = odataKey(args.artifactId);

      switch (args.action) {
        case "get_status": {
          const res = await client.get(`/api/v1/IntegrationRuntimeArtifacts${artKey}`);
          return ctx.ok(res.data);
        }
        case "get_error_info": {
          const res = await client.get(
            `/api/v1/IntegrationRuntimeArtifacts${artKey}/ErrorInformation/$value`,
            undefined,
            TEXT_ACCEPT,
          );
          return ctx.ok(parsedText(res.data));
        }
        case "undeploy": {
          await client.delete(`/api/v1/IntegrationRuntimeArtifacts${artKey}`);
          return ctx.ok({ success: true, undeployedArtifactId: args.artifactId });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported action: ${String(args.action)}`);
      }
    },
  }),
  defineTool({
    name: "sap_cpi_get_message_processing_logs",
    description:
      "Query and inspect Message Processing Logs (MPL) to monitor messages and their runs, diagnose failed messages, view error details, and inspect attachments.",
    access: { level: "read" },
    inputSchema: {
      detail: z
        .enum(["list", "summary", "error_info", "runs", "attachments", "custom_headers"])
        .default("list")
        .describe(
          "Detail level to retrieve. runs: when each run of a message started and stopped, and its state; SAP publishes no request for the steps of a run",
        ),
      messageGuid: z
        .string()
        .optional()
        .describe("Message GUID (required for summary, error_info, runs, attachments, custom_headers)"),
      status: z
        .enum(["FAILED", "COMPLETED", "PROCESSING", "ESCALATED", "RETRY", "CANCELLED", "DISCARDED", "ABANDONED"])
        .optional()
        .describe("Filter logs by status"),
      integrationFlowName: z.string().optional().describe("Filter logs by specific Integration Flow name"),
      from: fromSchema.describe("list: messages that started at or after this time, ISO 8601 with a zone"),
      to: toSchema.describe("list: messages that started before this time, ISO 8601 with a zone"),
      top: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .default(20)
        .describe("Max number of logs to return (1-50, defaults to 20)"),
      skip: z.number().int().min(0).optional().describe("Skip offset for pagination"),
    },
    identifiers: {
      messageGuid: usedBy(
        { detail: ["summary", "error_info", "runs", "attachments", "custom_headers"] },
        sapObject.message,
      ),
      integrationFlowName: usedBy({ detail: ["list"] }, sapObject.flowName),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.detail === "list") {
        const filter = odataAnd(
          args.status && odataEq("Status", args.status),
          args.integrationFlowName && odataEq("IntegrationFlowName", args.integrationFlowName),
          timeWindow({ from: args.from, to: args.to }).filter,
        );

        const query: Record<string, string | number | undefined> = {
          $top: args.top,
          $orderby: "LogStart desc",
        };
        if (filter) {
          query["$filter"] = filter;
        }
        if (args.skip !== undefined) {
          query["$skip"] = args.skip;
        }

        const res = await client.get("/api/v1/MessageProcessingLogs", query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.messageGuid) {
        return ctx.fail("INVALID_REQUEST", `messageGuid is required when detail is: ${String(args.detail)}`);
      }

      const guidKey = odataKey(args.messageGuid);

      switch (args.detail) {
        case "summary": {
          const res = await client.get(`/api/v1/MessageProcessingLogs${guidKey}`);
          return ctx.ok(res.data);
        }
        case "error_info": {
          // SAP keeps the text apart from the metadata.
          const [res, text] = await Promise.all([
            client.get<Record<string, unknown>>(`${MPL}${guidKey}/ErrorInformation`),
            errorInformation(client, args.messageGuid),
          ]);
          const errorText = text === undefined ? null : errorExcerpt(text, ERROR_HEAD_CHARS, ERROR_TAIL_CHARS);
          return ctx.ok({ ...res.data, errorText });
        }
        case "runs": {
          // As in the links of SAP's answers. With $expand=RunSteps, a tenant answered 501.
          const res = await client.get(`/api/v1/MessageProcessingLogs${guidKey}/Runs`);
          return ctx.ok(res.data, res.hasMore);
        }
        case "attachments": {
          const res = await client.get(`/api/v1/MessageProcessingLogs${guidKey}/Attachments`);
          return ctx.ok(res.data, res.hasMore);
        }
        case "custom_headers": {
          const res = await client.get(`/api/v1/MessageProcessingLogs${guidKey}/CustomHeaderProperties`);
          return ctx.ok(res.data, res.hasMore);
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported detail option: ${String(args.detail)}`);
      }
    },
  }),
];
