/**
 * src/domains/OpenConnectors/tools/operations.ts
 *
 * sap_oc_manage_hub, sap_oc_manage_job, sap_oc_get_usage_analytics.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { target } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { pathSegment } from "../../../core/odata.js";
import { resolveOcPath } from "../shared.js";

/** A job without the times that its schedule sets. */
const jobState = target({
  at: ({ jobId }) => resolveOcPath(`jobs/${pathSegment(String(jobId))}`),
  without: ["nextFireTime", "previousFireTime", "startTime"],
});

export const operationsTools = [
  defineTool({
    name: "sap_oc_manage_hub",
    description:
      "Explore functional connector hubs in SAP Open Connectors: list hubs (e.g. CRM, Helpdesk, Finance, Documents) or retrieve connectors within a hub.",
    access: { level: "read" },
    inputSchema: {
      action: z.enum(["list", "get", "list_elements"]).describe("Hub action to perform"),
      hubKey: z
        .string()
        .optional()
        .describe("Hub key (e.g. 'crm', 'finance', 'helpdesk', 'documents') — required for get and list_elements"),
      pageSize: z.number().int().min(1).max(50).optional().describe("Max number of records to return"),
      nextPage: z.string().optional().describe("Pagination cursor token"),
    },
    identifiers: { hubKey: usedBy({ action: ["get", "list_elements"] }, "targets.hub") },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const query: Record<string, string | number | undefined> = {};
      if (args.pageSize !== undefined) query["pageSize"] = args.pageSize;
      if (args.nextPage) query["nextPage"] = args.nextPage;

      if (args.action === "list") {
        const res = await client.get(resolveOcPath("hubs"), query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.hubKey) {
        return ctx.fail("INVALID_REQUEST", `hubKey is required for action: ${String(args.action)}`);
      }

      const encodedKey = pathSegment(args.hubKey);

      if (args.action === "get") {
        const res = await client.get(resolveOcPath(`hubs/${encodedKey}`));
        return ctx.ok(res.data);
      }

      if (args.action === "list_elements") {
        const res = await client.get(resolveOcPath(`hubs/${encodedKey}/elements`), query);
        return ctx.ok(res.data, res.hasMore);
      }

      return ctx.fail("INVALID_REQUEST", `Unsupported hub action: ${String(args.action)}`);
    },
  }),
  defineTool({
    name: "sap_oc_manage_job",
    description:
      "Manage scheduled background jobs, review execution history, or inspect connector instances where event polling was suspended.",
    access: {
      field: "action",
      actions: {
        list: "read",
        get: "read",
        list_history: "read",
        list_executions: "read",
        list_disabled_polling: "read",
        enable: "write",
        disable: "write",
        delete: "destructive",
      },
    },
    changes: { enable: jobState, disable: jobState, delete: jobState },
    inputSchema: {
      action: z
        .enum([
          "list",
          "get",
          "list_history",
          "list_executions",
          "enable",
          "disable",
          "delete",
          "list_disabled_polling",
        ])
        .describe("Job action to perform"),
      jobId: z.string().optional().describe("Job ID (required for get, list_history, enable, disable, delete)"),
      pageSize: z.number().int().min(1).max(50).optional().describe("Max number of records to return"),
      nextPage: z.string().optional().describe("Pagination cursor token"),
    },
    identifiers: {
      jobId: usedBy({ action: ["get", "list_history", "enable", "disable", "delete"] }, "targets.job_id"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const query: Record<string, string | number | undefined> = {};
      if (args.pageSize !== undefined) query["pageSize"] = args.pageSize;
      if (args.nextPage) query["nextPage"] = args.nextPage;

      if (args.action === "list") {
        const res = await client.get(resolveOcPath("jobs"), query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (args.action === "list_executions") {
        const res = await client.get(resolveOcPath("jobs/executions"), query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (args.action === "list_disabled_polling") {
        const res = await client.get(resolveOcPath("instances/event-polling-disabled"));
        return ctx.ok(res.data);
      }

      if (!args.jobId) {
        return ctx.fail("INVALID_REQUEST", `jobId is required for action: ${String(args.action)}`);
      }

      const encodedId = pathSegment(args.jobId);

      switch (args.action) {
        case "get": {
          const res = await client.get(resolveOcPath(`jobs/${encodedId}`));
          return ctx.ok(res.data);
        }
        case "list_history": {
          const res = await client.get(resolveOcPath(`jobs/${encodedId}/history`), query);
          return ctx.ok(res.data, res.hasMore);
        }
        case "enable": {
          const res = await client.put(resolveOcPath(`jobs/${encodedId}/enable`));
          return ctx.ok(res.data || { success: true, enabledJobId: args.jobId });
        }
        case "disable": {
          const res = await client.put(resolveOcPath(`jobs/${encodedId}/disable`));
          return ctx.ok(res.data || { success: true, disabledJobId: args.jobId });
        }
        case "delete": {
          await client.delete(resolveOcPath(`jobs/${encodedId}`));
          return ctx.ok({ success: true, deletedJobId: args.jobId });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported job action: ${String(args.action)}`);
      }
    },
  }),
  defineTool({
    name: "sap_oc_get_usage_analytics",
    description:
      "Query usage records, execution latency, error counts, and security audit logs in SAP Open Connectors.",
    access: { level: "read" },
    inputSchema: {
      category: z
        .enum(["usage", "activity", "statuses", "times", "audit_logs"])
        .describe("Analytics category to retrieve"),
      from: z
        .string()
        .optional()
        .describe("Start date/time (ISO 8601 or YYYY-MM-DD); required for activity, statuses and times"),
      to: z
        .string()
        .optional()
        .describe("End date/time (ISO 8601 or YYYY-MM-DD); required for activity, statuses and times"),
      status: z.enum(["SUCCESS", "FAILED"]).optional().describe("Filter usage logs by status (SUCCESS or FAILED)"),
      hub: z.string().optional().describe("Filter usage logs by hub key (e.g. 'crm')"),
      interval: z
        .enum(["minute", "hour", "day", "week", "month", "year"])
        .optional()
        .describe("Aggregation interval for activity, statuses, or times"),
      pageSize: z.number().int().min(1).max(50).optional().describe("Max number of records to return"),
      nextPage: z.string().optional().describe("Pagination cursor token"),
    },
    identifiers: { hub: usedBy({ category: ["usage"] }, "targets.hub") },
    handler: async (args, ctx) => {
      if (["activity", "statuses", "times"].includes(args.category) && !(args.from && args.to)) {
        return ctx.fail(
          "INVALID_REQUEST",
          `from and to are required for ${args.category}: SAP reports a time range only`,
        );
      }
      const client = ctx.client;
      const query: Record<string, string | number | undefined> = {};
      if (args.from) query["from"] = args.from;
      if (args.to) query["to"] = args.to;
      if (args.pageSize !== undefined) query["pageSize"] = args.pageSize;
      if (args.nextPage) query["nextPage"] = args.nextPage;

      switch (args.category) {
        case "usage": {
          if (args.status) query["status"] = args.status;
          if (args.hub) query["hub"] = args.hub;
          const res = await client.get(resolveOcPath("usage"), query);
          return ctx.ok(res.data, res.hasMore);
        }
        case "activity": {
          if (args.interval) query["interval"] = args.interval;
          const res = await client.get(resolveOcPath("usage/analytics/activity"), query);
          return ctx.ok(res.data, res.hasMore);
        }
        case "statuses": {
          if (args.interval) query["interval"] = args.interval;
          const res = await client.get(resolveOcPath("usage/analytics/statuses"), query);
          return ctx.ok(res.data, res.hasMore);
        }
        case "times": {
          if (args.interval) query["interval"] = args.interval;
          const res = await client.get(resolveOcPath("usage/analytics/times"), query);
          return ctx.ok(res.data, res.hasMore);
        }
        case "audit_logs": {
          const res = await client.get(resolveOcPath("audit-logs"), query);
          return ctx.ok(res.data, res.hasMore);
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported category: ${String(args.category)}`);
      }
    },
  }),
];
