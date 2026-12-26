/**
 * src/domains/APIManagement/tools/keys.ts
 *
 * sap_apim_manage_key_value_map, sap_apim_manage_application.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { target } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { odataKey } from "../../../core/odata.js";
import { listLinked, resolvePath } from "../shared.js";

export const keysTools = [
  defineTool({
    name: "sap_apim_manage_key_value_map",
    description:
      "Inspect, read values, or create entries in Key-Value Maps (KVM) for environment configurations and secrets in SAP API Management.",
    access: {
      field: "action",
      actions: { list_entries: "read", get_entry: "read", create_entry: "write", delete_entry: "destructive" },
    },
    changes: {
      create_entry: target({
        at: ({ mapName, keyName }) =>
          resolvePath(`KeyMapEntryValues${odataKey({ map_name: String(mapName), name: String(keyName) })}`),
      }),
      delete_entry: target(),
    },
    redactKeys: ["value"],
    inputSchema: {
      action: z
        .enum(["list_entries", "get_entry", "create_entry", "delete_entry"])
        .describe("Action to perform on Key-Value Map"),
      mapName: z.string().describe("Name of the Key-Value Map (e.g. 'PaymentGateway_Config')"),
      keyName: z
        .string()
        .optional()
        .describe("Specific key name within the map (required for get_entry, create_entry, delete_entry)"),
      value: z.string().optional().describe("Value to store for the key (required for create_entry)"),
    },
    identifiers: {
      mapName: "targets.key_value_map_name",
      keyName: usedBy({ action: ["get_entry", "create_entry", "delete_entry"] }, "targets.key_name"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const mapKey = odataKey(args.mapName);

      switch (args.action) {
        case "list_entries": {
          const path = resolvePath(`KeyMapEntries${mapKey}/keyMapEntryValues`);
          const res = await client.get(path);
          return ctx.ok(res.data, res.hasMore);
        }
        case "get_entry": {
          if (!args.keyName) {
            return ctx.fail("INVALID_REQUEST", "keyName is required for get_entry");
          }
          const valKey = odataKey({ map_name: args.mapName, name: args.keyName });
          const path = resolvePath(`KeyMapEntryValues${valKey}`);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "create_entry": {
          if (!args.keyName || args.value === undefined) {
            return ctx.fail("INVALID_REQUEST", "keyName and value are required for create_entry");
          }
          const payload = {
            map_name: args.mapName,
            name: args.keyName,
            value: args.value,
          };
          const res = await client.post(resolvePath("KeyMapEntryValues"), payload);
          return ctx.ok(res.data);
        }
        case "delete_entry": {
          if (!args.keyName) {
            return ctx.fail("INVALID_REQUEST", "keyName is required for delete_entry");
          }
          const valKey = odataKey({ map_name: args.mapName, name: args.keyName });
          const path = resolvePath(`KeyMapEntryValues${valKey}`);
          await client.delete(path);
          return ctx.ok({
            success: true,
            deletedKey: args.keyName,
            mapName: args.mapName,
          });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported KVM action: ${String(args.action)}`);
      }
    },
  }),
  defineTool({
    name: "sap_apim_manage_application",
    description:
      "Inspect registered developer applications, retrieve API keys/credentials, and list subscribed products in SAP API Management.",
    access: { level: "read" },
    inputSchema: {
      action: z.enum(["get", "list_products", "get_api_key"]).describe("Action to perform on the Application"),
      appName: z.string().describe("Technical Name or ID of the Application (e.g. 'Portal_Web_App')"),
    },
    identifiers: { appName: "targets.application_name" },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const appKey = odataKey(args.appName);

      switch (args.action) {
        case "get": {
          const path = resolvePath(`Applications${appKey}`);
          const res = await client.get(path);
          return ctx.ok(res.data);
        }
        case "list_products":
          return listLinked(ctx, `Applications${appKey}`, "apiProducts");
        case "get_api_key": {
          const path = resolvePath(`Applications${appKey}`);
          const res = await client.get(path, { $select: "id,title,app_key,status_code,valid_to" });
          return ctx.ok(res.data);
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported application action: ${String(args.action)}`);
      }
    },
  }),
];
