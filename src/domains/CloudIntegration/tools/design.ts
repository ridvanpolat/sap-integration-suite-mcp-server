/**
 * src/domains/CloudIntegration/tools/design.ts
 *
 * sap_cpi_manage_package, sap_cpi_manage_designtime_artifact.
 */

import { sapObject, usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { OptionalReads } from "../../../core/apiClient.js";
import { OTHER_FIELDS_UNKNOWN, target } from "../../../core/change-plan/state.js";
import { HASH_FORM } from "../../../core/content-hash.js";
import { commonShape } from "../../../core/results.js";
import { defineTool } from "../../../core/tools.js";
import { odataKey, odataString } from "../../../core/odata.js";
import { maybeDone } from "../../../core/unknown-outcome.js";
import { deployState, packageState } from "./change-state.js";
import {
  artifactOutput,
  deployed,
  deploymentStatus,
  maybeDeployed,
  readLatestCheck,
  readToDeploy,
  refuseOther,
  taskIdOf,
} from "./deployment.js";
import { notYetShownBy } from "./not-yet-shown.js";

export const designTools = [
  defineTool({
    name: "sap_cpi_manage_package",
    description: "Inspect, create, update, or delete Integration Packages in SAP Cloud Integration.",
    access: {
      field: "action",
      actions: { get: "read", list_artifacts: "read", create: "write", update: "write", delete: "destructive" },
    },
    changes: {
      create: target({ at: ({ packageId }) => `/api/v1/IntegrationPackages${odataKey(String(packageId))}` }),
      update: target({ note: OTHER_FIELDS_UNKNOWN }),
      delete: packageState,
    },
    inputSchema: {
      action: z
        .enum(["get", "create", "update", "delete", "list_artifacts"])
        .describe("Action to perform on the integration package"),
      packageId: z.string().describe("Technical ID of the integration package (e.g. 'CPI_Order_Processing')"),
      name: z.string().optional().describe("Display Name (required for create)"),
      description: z.string().optional().describe("Package detailed description"),
      shortText: z.string().optional().describe("Short text summary"),
      version: z.string().optional().describe("Package version (defaults to '1.0.0')"),
    },
    identifiers: { packageId: sapObject.package, version: usedBy({ action: ["create", "update"] }, "targets.version") },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const pkgKey = odataKey(args.packageId);

      switch (args.action) {
        case "get": {
          const res = await client.get(`/api/v1/IntegrationPackages${pkgKey}`);
          return ctx.ok(res.data);
        }
        case "list_artifacts": {
          const res = await client.get(`/api/v1/IntegrationPackages${pkgKey}/IntegrationDesigntimeArtifacts`);
          return ctx.ok(res.data, res.hasMore);
        }
        case "create": {
          const payload = {
            Id: args.packageId,
            Name: args.name || args.packageId,
            Description: args.description || "",
            ShortText: args.shortText || args.description || "",
            Version: args.version || "1.0.0",
          };
          const res = await client.post("/api/v1/IntegrationPackages", payload);
          return ctx.ok(res.data);
        }
        case "update": {
          const payload: Record<string, string> = {};
          if (args.name) payload["Name"] = args.name;
          if (args.description !== undefined) payload["Description"] = args.description;
          if (args.shortText !== undefined) payload["ShortText"] = args.shortText;
          if (args.version) payload["Version"] = args.version;

          const res = await client.put(`/api/v1/IntegrationPackages${pkgKey}`, payload);
          return ctx.ok(res.data || { success: true, updatedPackageId: args.packageId });
        }
        case "delete": {
          await client.delete(`/api/v1/IntegrationPackages${pkgKey}`);
          return ctx.ok({ success: true, deletedPackageId: args.packageId });
        }
      }
    },
  }),
  defineTool({
    name: "sap_cpi_manage_designtime_artifact",
    description:
      "Inspect, deploy, or view configurations of designtime integration artifacts (iFlows, value mappings, script collections).",
    access: {
      field: "action",
      actions: { list: "read", get: "read", configurations: "read", deploy: "destructive", deploy_status: "read" },
    },
    changes: { deploy: deployState },
    inputSchema: {
      action: z
        .enum(["list", "get", "deploy", "configurations", "deploy_status"])
        .describe("Operation to perform on the designtime artifact"),
      packageId: z.string().optional().describe("Package ID containing the artifacts (required for list)"),
      artifactId: z
        .string()
        .optional()
        .describe("Technical ID of the artifact (required for get, deploy, configurations)"),
      version: z.string().optional().default("active").describe("Artifact version (defaults to 'active')"),
      taskId: z
        .string()
        .optional()
        .describe(
          "Task ID that deploy returned (required for deploy_status). Status: DEPLOYING, SUCCESS, FAIL or FAIL_ON_LICENSE_ERROR",
        ),
      expectedContentHash: z
        .string()
        .regex(HASH_FORM, "64 hexadecimal digits")
        .optional()
        .describe(
          "For deploy: content_hash of the integration flow as you have read it. If its content is another one now, nothing is deployed",
        ),
    },
    identifiers: {
      packageId: usedBy({ action: ["list"] }, sapObject.package),
      artifactId: usedBy({ action: ["get", "deploy", "configurations"] }, sapObject.flow),
      version: usedBy({ action: ["get", "deploy", "configurations"] }, "targets.version"),
      taskId: usedBy({ action: ["deploy_status"] }, "targets.task"),
      expectedContentHash: usedBy({ action: ["deploy"] }, "targets.content_hash"),
    },
    outputSchema: artifactOutput,
    sapRequests: {
      "`deploy`": "4: the version and its content before the deployment, and the latest guideline check after it",
      "Every other action": "1",
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const show = (data: unknown, hasMore?: boolean) =>
        ctx.ok(data, { hasMore, structured: commonShape(data, { hasMore }) });

      if (args.action === "list") {
        if (!args.packageId) {
          return ctx.fail("INVALID_REQUEST", "packageId is required for list: SAP lists artifacts per package only");
        }
        const res = await client.get(
          `/api/v1/IntegrationPackages${odataKey(args.packageId)}/IntegrationDesigntimeArtifacts`,
        );
        return show(res.data, res.hasMore);
      }

      if (args.action === "deploy_status") {
        if (!args.taskId) return ctx.fail("INVALID_REQUEST", "taskId is required for deploy_status: deploy returns it");
        const res = await client.get(`/api/v1/BuildAndDeployStatus${odataKey({ TaskId: args.taskId })}`);
        return ctx.ok(res.data, deploymentStatus(res.data));
      }

      if (!args.artifactId) {
        return ctx.fail("INVALID_REQUEST", `artifactId is required for action: ${String(args.action)}`);
      }

      const version = args.version || "active";
      const keySegment = odataKey({ Id: args.artifactId, Version: version });

      switch (args.action) {
        case "get": {
          const res = await client.get(`/api/v1/IntegrationDesigntimeArtifacts${keySegment}`);
          return show(res.data);
        }
        case "configurations": {
          const res = await client.get(`/api/v1/IntegrationDesigntimeArtifacts${keySegment}/Configurations`);
          return show(res.data, res.hasMore);
        }
        case "deploy": {
          // A deployment works without what is read around it, unless it is for a plan or to be compared with something.
          const optional = new OptionalReads(client);
          const expected = args.expectedContentHash;
          const reads = ctx.isPlan || expected !== undefined ? client : optional;
          const found = await readToDeploy(reads, { type: "integration_flow", id: args.artifactId, version });
          refuseOther(found, { expected, approved: ctx.approvedState, notYetShown: notYetShownBy(ctx.config) });
          ctx.record({ "targets.saved_version": found.version, "targets.content_hash": found.hash });
          let answer: unknown;
          try {
            const res = await client.request<unknown>({
              method: "POST",
              path: "/api/v1/DeployIntegrationDesigntimeArtifact",
              query: { Id: odataString(args.artifactId), Version: odataString(version) },
              // The ID of a task, which SAP can call JSON although it isn't.
              responseType: "text",
            });
            answer = res.data || { success: true, deployedArtifactId: args.artifactId };
          } catch (error) {
            const told = maybeDone(error, ctx.request, maybeDeployed(found));
            if (told) return told;
            throw error;
          }
          ctx.record({ "targets.task": taskIdOf(answer) });
          const { added, structured } = deployed(answer, found, await readLatestCheck(optional, found));
          return ctx.ok(answer, { added, structured });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported action: ${String(args.action)}`);
      }
    },
  }),
];
