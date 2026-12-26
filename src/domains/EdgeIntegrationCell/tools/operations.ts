/**
 * src/domains/EdgeIntegrationCell/tools/operations.ts
 *
 * sap_eic_manage_component, sap_eic_manage_job.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { target, unchecked } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { pathSegment } from "../../../core/odata.js";
import { listOf } from "../../../core/schema.js";
import { EIC_PATHS, ActionIds, queryOptions } from "../shared.js";

/** What a job's runs write into it. */
const RUNS = ["LastExecutionState", "LastExecutionTime", "NextExecutionTime"] as const;
const jobState = target({ without: RUNS });

export const operationsTools = [
  defineTool({
    name: "sap_eic_manage_component",
    description:
      "Monitor, inspect, and manage Edge Integration Cell components, pods, events, metrics, runtime parameters, and restart operations.",
    access: {
      field: "action",
      actions: {
        list: "read",
        get: "read",
        count: "read",
        list_pods: "read",
        count_pods: "read",
        get_pod: "read",
        pod_events: "read",
        count_pod_events: "read",
        pod_metrics: "read",
        count_pod_metrics: "read",
        runtime_parameters: "read",
        count_runtime_parameters: "read",
        restart: "destructive",
      },
    },
    changes: {
      restart: target({
        at: ({ componentId }) => `${EIC_PATHS.COMPONENTS_JOBS}/Components/${pathSegment(String(componentId))}`,
        without: ["Pods"],
        impact: { status: "OverallStatus" },
      }),
    },
    inputSchema: {
      action: z
        .enum([
          "list",
          "get",
          "count",
          "restart",
          "list_pods",
          "count_pods",
          "get_pod",
          "pod_events",
          "count_pod_events",
          "pod_metrics",
          "count_pod_metrics",
          "runtime_parameters",
          "count_runtime_parameters",
        ])
        .describe("Action on component or pod"),
      componentId: z.string().optional().describe("Component ID (e.g. 'WORKER', 'SOLACE')"),
      podName: z.string().optional().describe("Kubernetes pod name"),
      metricKey: z.string().optional().describe("Metric key name"),
      parameterName: z.string().optional().describe("Runtime parameter name"),
      filter: z.string().optional().describe("OData $filter expression"),
      select: z.string().optional().describe("OData $select property names"),
      expand: z.string().optional().describe("OData $expand navigation property"),
      orderBy: z.string().optional().describe("OData $orderby expression"),
      top: z.number().int().min(1).max(50).optional().describe("Max items"),
      skip: z.number().int().min(0).optional().describe("Items to skip"),
      count: z.boolean().optional().describe("Include count flag"),
    },
    identifiers: {
      componentId: usedBy(
        {
          action: [
            "get",
            "restart",
            "list_pods",
            "count_pods",
            "runtime_parameters",
            "count_runtime_parameters",
            "get_pod",
            "pod_events",
            "count_pod_events",
            "pod_metrics",
            "count_pod_metrics",
          ],
        },
        "targets.component_id",
      ),
      podName: usedBy(
        { action: ["get_pod", "pod_events", "count_pod_events", "pod_metrics", "count_pod_metrics"] },
        "targets.pod_name",
      ),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const base = EIC_PATHS.COMPONENTS_JOBS;
      const cId = args.componentId ? pathSegment(args.componentId) : "";

      if (args.action === "restart") {
        if (!cId) return ctx.fail("INVALID_REQUEST", "componentId is required");
        const { data } = await client.post(`${base}/Components/${cId}/com.sap.eic.api.restart`);
        return ctx.ok(data || { success: true, restartedComponent: args.componentId });
      }

      const pod = args.podName ? pathSegment(args.podName) : "";
      const q = queryOptions(args);
      switch (args.action) {
        case "list":
          return ctx.ok((await client.get(`${base}/Components`, q)).data);
        case "count":
          return ctx.ok((await client.get(`${base}/Components/$count`, q)).data);
        case "get":
          if (!cId) return ctx.fail("INVALID_REQUEST", "componentId is required");
          return ctx.ok((await client.get(`${base}/Components/${cId}`, q)).data);
        case "list_pods":
          if (!cId) return ctx.fail("INVALID_REQUEST", "componentId is required");
          return ctx.ok((await client.get(`${base}/Components/${cId}/Pods`, q)).data);
        case "count_pods":
          if (!cId) return ctx.fail("INVALID_REQUEST", "componentId is required");
          return ctx.ok((await client.get(`${base}/Components/${cId}/Pods/$count`, q)).data);
        case "get_pod":
          if (!cId || !pod) return ctx.fail("INVALID_REQUEST", "componentId and podName required");
          return ctx.ok((await client.get(`${base}/Components/${cId}/Pods/${pod}`, q)).data);
        case "pod_events":
          if (!cId || !pod) return ctx.fail("INVALID_REQUEST", "componentId and podName required");
          return ctx.ok((await client.get(`${base}/Components/${cId}/Pods/${pod}/Events`, q)).data);
        case "count_pod_events":
          if (!cId || !pod) return ctx.fail("INVALID_REQUEST", "componentId and podName required");
          return ctx.ok((await client.get(`${base}/Components/${cId}/Pods/${pod}/Events/$count`, q)).data);
        case "pod_metrics": {
          if (!cId || !pod) return ctx.fail("INVALID_REQUEST", "componentId and podName required");
          const path = args.metricKey
            ? `${base}/Components/${cId}/Pods/${pod}/Metrics/${pathSegment(args.metricKey)}`
            : `${base}/Components/${cId}/Pods/${pod}/Metrics`;
          return ctx.ok((await client.get(path, q)).data);
        }
        case "count_pod_metrics":
          if (!cId || !pod) return ctx.fail("INVALID_REQUEST", "componentId and podName required");
          return ctx.ok((await client.get(`${base}/Components/${cId}/Pods/${pod}/Metrics/$count`, q)).data);
        case "runtime_parameters": {
          if (!cId) return ctx.fail("INVALID_REQUEST", "componentId is required");
          const path = args.parameterName
            ? `${base}/Components/${cId}/RuntimeParameters/${pathSegment(args.parameterName)}`
            : `${base}/Components/${cId}/RuntimeParameters`;
          return ctx.ok((await client.get(path, q)).data);
        }
        case "count_runtime_parameters":
          if (!cId) return ctx.fail("INVALID_REQUEST", "componentId is required");
          return ctx.ok((await client.get(`${base}/Components/${cId}/RuntimeParameters/$count`, q)).data);
      }
    },
  }),
  defineTool({
    name: "sap_eic_manage_job",
    description:
      "Inspect, create, update, or delete background and diagnostic jobs and schedules on Edge Integration Cell.",
    access: {
      field: "action",
      actions: {
        list: "read",
        count: "read",
        get: "read",
        get_schedule: "read",
        create: "write",
        update: "write",
        patch: "write",
        update_schedule: "write",
        patch_schedule: "write",
        delete: "destructive",
      },
    },
    changes: {
      create: unchecked("SAP gives a new job its ID, so nothing can be read before it is there"),
      update: target({
        without: RUNS,
        note: "SAP replaces the whole schedule, and resets every parameter that isn't sent to its default.",
      }),
      patch: jobState,
      update_schedule: target({ note: "SAP replaces the whole schedule." }),
      patch_schedule: target(),
      delete: jobState,
    },
    inputSchema: {
      action: z
        .enum([
          "list",
          "count",
          "get",
          "create",
          "update",
          "patch",
          "delete",
          "get_schedule",
          "update_schedule",
          "patch_schedule",
        ])
        .describe(
          "Action on background job or schedule. update and update_schedule replace the whole schedule, and update resets every parameter that you leave out to its default. patch and patch_schedule change only what you pass",
        ),
      jobId: z.string().optional().describe("Job technical ID"),
      name: z.string().optional().describe("Display Name for job creation"),
      actionId: z
        .enum(ActionIds)
        .or(z.string())
        .optional()
        .describe("Action identifier (e.g. 'CleanupDiagnostics', 'CleanupDataStoreEntries')"),
      parameters: listOf(z.record(z.string(), z.unknown())).optional().describe("Job parameters array"),
      schedule: z.record(z.string(), z.unknown()).optional().describe("Job schedule configuration object"),
      filter: z.string().optional().describe("OData $filter expression"),
      select: z.string().optional().describe("OData $select property names"),
      expand: z.string().optional().describe("OData $expand navigation property (e.g. 'Schedule')"),
      orderBy: z.string().optional().describe("OData $orderby expression"),
      top: z.number().int().min(1).max(50).optional().describe("Max items to return"),
      skip: z.number().int().min(0).optional().describe("Items to skip"),
      count: z.boolean().optional().describe("Include count flag"),
    },
    identifiers: {
      jobId: usedBy(
        { action: ["get", "update", "patch", "delete", "get_schedule", "update_schedule", "patch_schedule"] },
        "targets.job_id",
      ),
      actionId: usedBy({ action: ["create"] }, "targets.job_action_id"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const base = EIC_PATHS.COMPONENTS_JOBS;

      if (args.action === "create") {
        if (!args.name || !args.actionId) {
          return ctx.fail("INVALID_REQUEST", "name and actionId are required to create a job");
        }
        const body = {
          Name: args.name,
          ActionId: args.actionId,
          Parameters: args.parameters || [],
          Schedule: args.schedule,
        };
        return ctx.ok((await client.post(`${base}/Jobs`, body)).data);
      }

      const jId = args.jobId ? pathSegment(args.jobId) : "";
      switch (args.action) {
        case "list": {
          const res = await client.get(`${base}/Jobs`, queryOptions(args));
          return ctx.ok(res.data, res.hasMore);
        }
        case "count":
          return ctx.ok((await client.get(`${base}/Jobs/$count`, queryOptions(args))).data);
        case "get":
          if (!jId) return ctx.fail("INVALID_REQUEST", "jobId is required");
          return ctx.ok((await client.get(`${base}/Jobs/${jId}`, queryOptions(args))).data);
        case "update": {
          if (!jId) return ctx.fail("INVALID_REQUEST", "jobId is required");
          const body = { Parameters: args.parameters, Schedule: args.schedule };
          return ctx.ok(
            (await client.put(`${base}/Jobs/${jId}`, body)).data || {
              success: true,
              updatedJobId: args.jobId,
            },
          );
        }
        case "patch": {
          if (!jId) return ctx.fail("INVALID_REQUEST", "jobId is required");
          const body: Record<string, unknown> = {};
          if (args.parameters) body["Parameters"] = args.parameters;
          if (args.schedule) body["Schedule"] = args.schedule;
          return ctx.ok(
            (await client.patch(`${base}/Jobs/${jId}`, body)).data || {
              success: true,
              patchedJobId: args.jobId,
            },
          );
        }
        case "delete":
          if (!jId) return ctx.fail("INVALID_REQUEST", "jobId is required");
          await client.delete(`${base}/Jobs/${jId}`);
          return ctx.ok({ success: true, deletedJobId: args.jobId });
        case "get_schedule":
          if (!jId) return ctx.fail("INVALID_REQUEST", "jobId is required");
          return ctx.ok((await client.get(`${base}/Jobs/${jId}/Schedule`)).data);
        case "update_schedule":
          if (!jId || !args.schedule) return ctx.fail("INVALID_REQUEST", "jobId and schedule are required");
          return ctx.ok(
            (await client.put(`${base}/Jobs/${jId}/Schedule`, args.schedule)).data || {
              success: true,
              updatedSchedule: args.jobId,
            },
          );
        case "patch_schedule":
          if (!jId || !args.schedule) return ctx.fail("INVALID_REQUEST", "jobId and schedule are required");
          return ctx.ok(
            (await client.patch(`${base}/Jobs/${jId}/Schedule`, args.schedule)).data || {
              success: true,
              patchedSchedule: args.jobId,
            },
          );
      }
    },
  }),
];
