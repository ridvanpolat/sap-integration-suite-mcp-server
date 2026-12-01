/**
 * src/domains/CloudIntegration/tools/stores.ts
 *
 * sap_cpi_manage_data_store, sap_cpi_manage_security_material, sap_cpi_manage_partner_directory.
 */

import { z } from "zod/v3";
import { defineTool } from "../../../core/tools.js";
import { odataEq, odataKey } from "../../../core/odata.js";

export const storesTools = [
  defineTool({
    name: "sap_cpi_manage_data_store",
    description:
      "Inspect and manage Data Stores, Data Store Entries, and runtime Variables stored in Cloud Integration.",
    access: {
      field: "action",
      actions: { list_stores: "read", list_entries: "read", get_entry: "read", delete_entry: "destructive" },
    },
    idempotent: true,
    inputSchema: {
      storeType: z.enum(["data_store", "variable"]).describe("Type of storage component"),
      action: z.enum(["list_stores", "list_entries", "get_entry", "delete_entry"]).describe("Operation to execute"),
      dataStoreName: z
        .string()
        .optional()
        .describe(
          "Name of the Data Store (required for list_entries, get_entry, delete_entry when storeType is data_store)",
        ),
      integrationFlow: z
        .string()
        .optional()
        .describe("Name of the associated Integration Flow (optional for variables or scoped entries)"),
      entryId: z.string().optional().describe("Entry ID (required for get_entry or delete_entry)"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.storeType === "variable") {
        if (args.action === "list_stores" || args.action === "list_entries") {
          const query: Record<string, string | undefined> = {};
          if (args.integrationFlow) {
            query["$filter"] = odataEq("IntegrationFlow", args.integrationFlow);
          }
          const res = await client.get("/api/v1/Variables", query);
          return ctx.ok(res.data, res.hasMore);
        }
        if (!args.entryId) {
          return ctx.fail("INVALID_REQUEST", `entryId is required for variable: ${String(args.action)}`);
        }
        const varKey = odataKey(args.entryId);
        if (args.action === "get_entry") {
          const res = await client.get(`/api/v1/Variables${varKey}`);
          return ctx.ok(res.data);
        }
        if (args.action === "delete_entry") {
          await client.delete(`/api/v1/Variables${varKey}`);
          return ctx.ok({ success: true, deletedVariable: args.entryId });
        }
      }

      // data_store handling
      if (args.action === "list_stores") {
        const res = await client.get("/api/v1/DataStores");
        return ctx.ok(res.data, res.hasMore);
      }

      if (args.action === "list_entries") {
        const query: Record<string, string | undefined> = {};
        if (args.dataStoreName) {
          query["$filter"] = odataEq("DataStoreName", args.dataStoreName);
        }
        const res = await client.get("/api/v1/DataStoreEntries", query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.dataStoreName || !args.entryId) {
        return ctx.fail("INVALID_REQUEST", "dataStoreName and entryId are required for get_entry / delete_entry");
      }

      const entryKey = odataKey({ DataStoreName: args.dataStoreName, Id: args.entryId });

      if (args.action === "get_entry") {
        const res = await client.get(`/api/v1/DataStoreEntries${entryKey}`);
        return ctx.ok(res.data);
      }

      if (args.action === "delete_entry") {
        await client.delete(`/api/v1/DataStoreEntries${entryKey}`);
        return ctx.ok({
          success: true,
          deletedEntry: args.entryId,
          dataStore: args.dataStoreName,
        });
      }

      return ctx.fail("INVALID_REQUEST", `Invalid store action: ${String(args.action)}`);
    },
  }),
  defineTool({
    name: "sap_cpi_manage_security_material",
    description:
      "Query and inspect security material including Keystore Entries, Certificates, User Credentials, and Certificate-to-User Mappings.",
    access: { level: "read" },
    inputSchema: {
      category: z.enum(["keystore", "user_credentials", "certificate_mappings"]).describe("Security material category"),
      action: z.enum(["list", "get"]).describe("Action to perform"),
      alias: z
        .string()
        .optional()
        .describe("Alias or Name of the Keystore entry, Credential, or Mapping (required for get)"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const endpointMap = {
        keystore: "KeystoreEntries",
        user_credentials: "UserCredentials",
        certificate_mappings: "CertificateUserMappings",
      };
      const endpoint = endpointMap[args.category];

      if (args.action === "list") {
        const res = await client.get(`/api/v1/${endpoint}`);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.alias) {
        return ctx.fail("INVALID_REQUEST", "alias is required for get action");
      }

      const res = await client.get(`/api/v1/${endpoint}${odataKey(args.alias)}`);
      return ctx.ok(res.data);
    },
  }),
  defineTool({
    name: "sap_cpi_manage_partner_directory",
    description:
      "Manage the B2B Partner Directory: inspect Partners, Authorized Users, Parameters, and Alternative Partner identifiers.",
    access: { level: "read" },
    inputSchema: {
      category: z
        .enum(["partners", "parameters", "authorized_users", "alternative_partners"])
        .describe("Partner directory component"),
      action: z.enum(["list", "get"]).describe("Action to perform"),
      pid: z.string().optional().describe("Partner ID (PID) — required for get or filtering"),
      id: z.string().optional().describe("Parameter ID, User Name, or Scheme"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const endpointMap = {
        partners: "Partners",
        parameters: "Parameters",
        authorized_users: "AuthorizedUsers",
        alternative_partners: "AlternativePartners",
      };
      const endpoint = endpointMap[args.category];

      if (args.action === "list") {
        const query: Record<string, string | undefined> = {};
        if (args.pid) query["$filter"] = odataEq("Pid", args.pid);
        const res = await client.get(`/api/v1/${endpoint}`, query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.pid) {
        return ctx.fail("INVALID_REQUEST", "pid is required for get action");
      }

      const keySegment =
        args.id && args.category === "parameters" ? odataKey({ Pid: args.pid, Id: args.id }) : odataKey(args.pid);

      const res = await client.get(`/api/v1/${endpoint}${keySegment}`);
      return ctx.ok(res.data);
    },
  }),
];
