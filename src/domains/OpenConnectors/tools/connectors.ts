/**
 * src/domains/OpenConnectors/tools/connectors.ts
 *
 * sap_oc_manage_connector, sap_oc_manage_instance.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { target } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { pathSegment } from "../../../core/odata.js";
import { listOf } from "../../../core/schema.js";
import { NEW_OBJECT, resolveOcPath } from "../shared.js";

/** A connector instance without what its own checks and refreshes write into it. */
const instanceState = target({
  at: ({ instanceId }) => resolveOcPath(`instances/${String(instanceId)}`),
  without: ["consecutiveRefreshFailureCount", "lastHeartbeatCheckTime"],
});

export const connectorsTools = [
  defineTool({
    name: "sap_oc_manage_connector",
    description:
      "Discover and inspect connectors (elements) in the SAP Open Connectors catalog: list connectors, inspect metadata, configuration parameters, authentication types, supported objects, or OpenAPI documentation.",
    access: { level: "read" },
    inputSchema: {
      action: z
        .enum(["list", "get", "get_metadata", "get_objects", "get_object_metadata", "get_docs"])
        .describe("Action to execute"),
      keyOrId: z
        .string()
        .optional()
        .describe(
          "Element key (e.g. 'salesforce', 'hubspot') or numeric ID (required for get, get_metadata, get_objects, get_object_metadata, get_docs)",
        ),
      objectName: z
        .string()
        .optional()
        .describe("Object name (e.g. 'contacts', 'accounts') — required for get_object_metadata"),
      hub: z
        .string()
        .optional()
        .describe("Optional hub key to filter connectors by (e.g. 'crm', 'helpdesk', 'finance')"),
      where: z.string().optional().describe("CEQL search expression (e.g. \"name='Salesforce' or active=true\")"),
      pageSize: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max number of records to return (1-50, defaults to 20)"),
      nextPage: z.string().optional().describe("Pagination cursor token"),
    },
    identifiers: {
      keyOrId: usedBy(
        { action: ["get", "get_metadata", "get_objects", "get_object_metadata", "get_docs"] },
        "targets.connector",
      ),
      objectName: usedBy({ action: ["get_object_metadata"] }, "targets.object_name"),
      hub: usedBy({ action: ["list"] }, "targets.hub"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "list") {
        const query: Record<string, string | number | undefined> = {};
        if (args.where) query["where"] = args.where;
        if (args.pageSize !== undefined) query["pageSize"] = args.pageSize;
        if (args.nextPage) query["nextPage"] = args.nextPage;

        const endpoint = args.hub ? `hubs/${pathSegment(args.hub)}/elements` : "elements";
        const res = await client.get(resolveOcPath(endpoint), query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.keyOrId) {
        return ctx.fail("INVALID_REQUEST", `keyOrId is required for action: ${String(args.action)}`);
      }

      const encodedKey = pathSegment(args.keyOrId);

      switch (args.action) {
        case "get": {
          const res = await client.get(resolveOcPath(`elements/${encodedKey}`));
          return ctx.ok(res.data);
        }
        case "get_metadata": {
          const res = await client.get(resolveOcPath(`elements/${encodedKey}/metadata`));
          return ctx.ok(res.data);
        }
        case "get_objects": {
          const res = await client.get(resolveOcPath(`elements/${encodedKey}/objects`));
          return ctx.ok(res.data, res.hasMore);
        }
        case "get_object_metadata": {
          if (!args.objectName) {
            return ctx.fail("INVALID_REQUEST", "objectName is required for get_object_metadata");
          }
          const encodedObj = pathSegment(args.objectName);
          const res = await client.get(resolveOcPath(`elements/${encodedKey}/objects/${encodedObj}/metadata`));
          return ctx.ok(res.data);
        }
        case "get_docs": {
          const res = await client.get(resolveOcPath(`elements/${encodedKey}/docs`));
          return ctx.ok(res.data);
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported connector action: ${String(args.action)}`);
      }
    },
  }),
  defineTool({
    name: "sap_oc_manage_instance",
    description:
      "Manage authenticated connector instances in SAP Open Connectors: list instances, get details, create new connections, update configurations, delete instances, enable/disable, and validate connection health.",
    access: {
      field: "action",
      actions: {
        list: "read",
        get: "read",
        get_config: "read",
        create: "write",
        update: "write",
        enable: "write",
        disable: "write",
        validate: "write",
        delete: "destructive",
      },
    },
    changes: {
      create: NEW_OBJECT,
      update: instanceState,
      enable: instanceState,
      disable: instanceState,
      validate: instanceState,
      delete: instanceState,
    },
    openWorld: true,
    inputSchema: {
      action: z
        .enum(["list", "get", "create", "update", "delete", "get_config", "enable", "disable", "validate"])
        .describe("Instance action to perform"),
      instanceId: z
        .number()
        .int()
        .optional()
        .describe("Numeric instance ID (required for get, update, delete, get_config, enable, disable, validate)"),
      name: z.string().optional().describe("Name of the instance (required for create)"),
      elementKey: z
        .string()
        .optional()
        .describe("Connector element key (e.g. 'salesforce', 'hubspot') — required for create"),
      configuration: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Configuration properties map for the connector instance (e.g. oauth.api.key, oauth.api.secret)"),
      tags: listOf(z.string()).optional().describe("Tags associated with the instance"),
      where: z.string().optional().describe("CEQL search filter (e.g. \"name='SFDC Production' or valid=true\")"),
      pageSize: z.number().int().min(1).max(50).optional().describe("Max number of instances to return"),
      nextPage: z.string().optional().describe("Pagination cursor token"),
    },
    identifiers: { instanceId: "targets.instance_id", elementKey: usedBy({ action: ["create"] }, "targets.connector") },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "list") {
        const query: Record<string, string | number | undefined> = {};
        if (args.where) query["where"] = args.where;
        if (args.pageSize !== undefined) query["pageSize"] = args.pageSize;
        if (args.nextPage) query["nextPage"] = args.nextPage;

        const res = await client.get(resolveOcPath("instances"), query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (args.action === "create") {
        if (!args.name || !args.elementKey) {
          return ctx.fail("INVALID_REQUEST", "name and elementKey are required for create instance");
        }
        const body: Record<string, unknown> = {
          name: args.name,
          element: { key: args.elementKey },
          configuration: args.configuration ?? {},
        };
        if (args.tags) body["tags"] = args.tags;

        const res = await client.post(resolveOcPath("instances"), body);
        return ctx.ok(res.data);
      }

      if (args.instanceId === undefined) {
        return ctx.fail("INVALID_REQUEST", `instanceId is required for action: ${String(args.action)}`);
      }

      const id = args.instanceId;

      switch (args.action) {
        case "get": {
          const res = await client.get(resolveOcPath(`instances/${id}`));
          return ctx.ok(res.data);
        }
        case "update": {
          const body: Record<string, unknown> = {};
          if (args.name !== undefined) body["name"] = args.name;
          if (args.configuration !== undefined) body["configuration"] = args.configuration;
          if (args.tags !== undefined) body["tags"] = args.tags;

          const res = await client.patch(resolveOcPath(`instances/${id}`), body);
          return ctx.ok(res.data || { success: true, updatedInstanceId: id });
        }
        case "delete": {
          await client.delete(resolveOcPath(`instances/${id}`));
          return ctx.ok({ success: true, deletedInstanceId: id });
        }
        case "get_config": {
          const res = await client.get(resolveOcPath(`instances/${id}/configuration`));
          return ctx.ok(res.data);
        }
        case "enable": {
          const res = await client.put(resolveOcPath(`instances/${id}/enabled`));
          return ctx.ok(res.data || { success: true, enabledInstanceId: id });
        }
        case "disable": {
          await client.delete(resolveOcPath(`instances/${id}/enabled`));
          return ctx.ok({ success: true, disabledInstanceId: id });
        }
        case "validate": {
          const res = await client.post(resolveOcPath("instances/validate"), {
            instanceIds: [id],
          });
          return ctx.ok(res.data || { success: true, validatedInstanceId: id });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported instance action: ${String(args.action)}`);
      }
    },
  }),
];
