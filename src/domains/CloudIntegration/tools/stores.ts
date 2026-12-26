/**
 * src/domains/CloudIntegration/tools/stores.ts
 *
 * sap_cpi_manage_data_store, sap_cpi_manage_security_material, sap_cpi_manage_partner_directory.
 */

import { sapObject, usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { target } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { hexText, odataEq, odataKey } from "../../../core/odata.js";
import { pickFromCollection, readCollection } from "../../../core/odata-pages.js";
import { TENANT_KEYSTORE, resultLimit } from "../shared.js";

interface StoreEntry {
  readonly DataStoreName?: string | null;
  readonly IntegrationFlow?: string | null;
}

/** Names of the arguments a call left out. An empty string is a value: SAP uses it for global visibility. */
const missingOf = (args: Readonly<Record<string, string | undefined>>): string[] =>
  Object.keys(args).filter((name) => args[name] === undefined);

const REQUIRED_HINT =
  "SAP identifies an entry by all of them. Take them from list_entries; integrationFlow is an empty string for global visibility.";

/** The calls that look at the entries of data stores. */
const DATA_STORE_CALLS = { storeType: ["data_store"], action: ["list_entries", "get_entry", "delete_entry"] };
const ONE_ALTERNATIVE_PARTNER = { category: ["alternative_partners"], action: ["get"] };

export const storesTools = [
  defineTool({
    name: "sap_cpi_manage_data_store",
    description:
      "Inspect and manage Data Stores, Data Store Entries, and runtime Variables stored in Cloud Integration.",
    access: {
      field: "action",
      actions: { list_stores: "read", list_entries: "read", get_entry: "read", delete_entry: "destructive" },
    },
    // Flows write entries and variables all the time.
    changes: { delete_entry: target({ existenceOnly: true }) },
    idempotent: true,
    inputSchema: {
      storeType: z.enum(["data_store", "variable"]).describe("Type of storage component"),
      action: z.enum(["list_stores", "list_entries", "get_entry", "delete_entry"]).describe("Operation to execute"),
      dataStoreName: z
        .string()
        .optional()
        .describe(
          "Name of the Data Store (required for get_entry and delete_entry when storeType is data_store; narrows list_entries)",
        ),
      integrationFlow: z
        .string()
        .optional()
        .describe(
          "ID of the Integration Flow the store or variable belongs to (required for get_entry and delete_entry, empty string for global visibility; narrows list_entries)",
        ),
      entryId: z
        .string()
        .optional()
        .describe("Entry ID, or name of the variable (required for get_entry and delete_entry)"),
      type: z
        .string()
        .optional()
        .describe(
          "Type of the Data Store as the lists show it. Leave it out except for stores created by adapters or flow steps such as the Aggregator",
        ),
    },
    identifiers: {
      storeType: "targets.store_type",
      dataStoreName: usedBy(DATA_STORE_CALLS, "targets.data_store_name"),
      integrationFlow: usedBy([DATA_STORE_CALLS, { storeType: ["variable"] }], sapObject.flow),
      entryId: usedBy({ action: ["get_entry", "delete_entry"] }, "targets.entry_id"),
      type: usedBy(DATA_STORE_CALLS, "targets.data_store_type"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const { storeType, action, integrationFlow, entryId } = args;

      if (action === "list_stores" && storeType === "data_store") {
        const res = await client.get("/api/v1/DataStores");
        return ctx.ok(res.data, res.hasMore);
      }

      if (action === "list_stores" || action === "list_entries") {
        const { dataStoreName, type: Type = "" } = args;
        if (storeType === "data_store" && dataStoreName && integrationFlow) {
          const store = odataKey({ DataStoreName: dataStoreName, IntegrationFlow: integrationFlow, Type });
          const res = await client.get(`/api/v1/DataStores${store}/Entries`);
          return ctx.ok(res.data, res.hasMore);
        }
        // SAP supports no $filter on these lists.
        const page = await pickFromCollection<StoreEntry>(
          client,
          storeType === "variable" ? "/api/v1/Variables" : "/api/v1/DataStoreEntries",
          (entry) =>
            (!integrationFlow || entry.IntegrationFlow === integrationFlow) &&
            (storeType === "variable" || !dataStoreName || entry.DataStoreName === dataStoreName),
          resultLimit(ctx),
        );
        return ctx.ok(page.data, page.hasMore);
      }

      if (storeType === "variable") {
        const missing = missingOf({ entryId, integrationFlow });
        if (missing.length > 0 || !entryId || integrationFlow === undefined) {
          return ctx.fail(
            "INVALID_REQUEST",
            `${missing.join(" and ") || "entryId"} required for ${action}: ${REQUIRED_HINT}`,
          );
        }
        const variable = `/api/v1/Variables${odataKey({ VariableName: entryId, IntegrationFlow: integrationFlow })}`;
        if (action === "get_entry") {
          const res = await client.get(variable);
          return ctx.ok(res.data);
        }
        await client.delete(variable);
        return ctx.ok({ success: true, deletedVariable: entryId });
      }

      const { dataStoreName, type: Type = "" } = args;
      const missing = missingOf({ dataStoreName, entryId, integrationFlow });
      if (missing.length > 0 || !dataStoreName || !entryId || integrationFlow === undefined) {
        return ctx.fail(
          "INVALID_REQUEST",
          `${missing.join(" and ") || "dataStoreName and entryId"} required for ${action}: ${REQUIRED_HINT}`,
        );
      }
      const entry = `/api/v1/DataStoreEntries${odataKey({
        Id: entryId,
        DataStoreName: dataStoreName,
        IntegrationFlow: integrationFlow,
        Type,
      })}`;
      if (action === "get_entry") {
        const res = await client.get(entry);
        return ctx.ok(res.data);
      }
      await client.delete(entry);
      return ctx.ok({ success: true, deletedEntry: entryId, dataStore: dataStoreName });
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
    identifiers: { category: "targets.category", alias: usedBy({ action: ["get"] }, "targets.alias") },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const endpointMap = {
        keystore: "KeystoreEntries",
        user_credentials: "UserCredentials",
        certificate_mappings: "CertificateUserMappings",
      };
      const endpoint = endpointMap[args.category];
      const keystore = args.category === "keystore";
      const query = keystore ? TENANT_KEYSTORE : undefined;

      if (args.action === "list") {
        const res = await client.get(`/api/v1/${endpoint}`, query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (!args.alias) {
        return ctx.fail("INVALID_REQUEST", "alias is required for get action");
      }

      // SAP takes the alias of a keystore entry in hex form.
      const key = odataKey(keystore ? hexText(args.alias) : args.alias);
      const res = await client.get(`/api/v1/${endpoint}${key}`, query);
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
      pid: z
        .string()
        .optional()
        .describe("Partner ID (PID): narrows a list; required for get on partners and parameters"),
      id: z
        .string()
        .optional()
        .describe(
          "Parameter ID, user name, or ID of the alternative partner (required for get on parameters, authorized_users and alternative_partners)",
        ),
      parameterType: z
        .enum(["string", "binary"])
        .optional()
        .describe("Kind of parameters to read (defaults to string; SAP keeps string and binary parameters apart)"),
      agency: z.string().optional().describe("Agency of the alternative partner (required for its get)"),
      scheme: z.string().optional().describe("Scheme of the alternative partner (required for its get)"),
    },
    identifiers: {
      category: "targets.category",
      pid: usedBy([{ action: ["list"] }, { category: ["partners", "parameters"] }], "targets.partner_id"),
      id: usedBy(
        { action: ["get"], category: ["parameters", "authorized_users", "alternative_partners"] },
        "targets.id",
      ),
      parameterType: usedBy({ category: ["parameters"] }, "targets.parameter_type"),
      agency: usedBy(ONE_ALTERNATIVE_PARTNER, "targets.agency"),
      scheme: usedBy(ONE_ALTERNATIVE_PARTNER, "targets.scheme"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const { category, pid, id, agency, scheme } = args;
      const endpointMap = {
        partners: "Partners",
        parameters: args.parameterType === "binary" ? "BinaryParameters" : "StringParameters",
        authorized_users: "AuthorizedUsers",
        alternative_partners: "AlternativePartners",
      };
      const path = `/api/v1/${endpointMap[category]}`;

      if (category === "partners") {
        // SAP publishes the list of partners only, without a filter and without a read of one partner.
        const isPartner = (partner: { Pid?: string | null }) => !pid || partner.Pid === pid;
        if (args.action === "list") {
          const page = await pickFromCollection(client, path, isPartner, resultLimit(ctx));
          return ctx.ok(page.data, page.hasMore);
        }
        if (!pid) return ctx.fail("INVALID_REQUEST", "pid is required for get action");
        const { items, complete } = await readCollection<{ Pid?: string | null }>(client, path);
        const partner = items.find(isPartner);
        if (partner) return ctx.ok(partner);
        return ctx.fail(
          "UPSTREAM_NOT_FOUND",
          complete
            ? `SAP lists no partner with the ID ${JSON.stringify(pid)}`
            : `The partner ${JSON.stringify(pid)} is not among the first ${items.length} that SAP lists, and there are more`,
          { quoted: true },
        );
      }

      if (args.action === "list") {
        const res = await client.get(path, pid ? { $filter: odataEq("Pid", pid) } : {});
        return ctx.ok(res.data, res.hasMore);
      }

      const needed = {
        parameters: { pid, id },
        authorized_users: { id },
        alternative_partners: { agency, scheme, id },
      }[category];
      const missing = Object.entries(needed).filter(([, value]) => !value);
      if (missing.length > 0) {
        return ctx.fail(
          "INVALID_REQUEST",
          `${missing.map(([name]) => name).join(" and ")} required for get on ${category}: SAP identifies the entry by ${Object.keys(needed).join(", ")}`,
        );
      }
      const key = {
        parameters: () => odataKey({ Pid: pid ?? "", Id: id ?? "" }),
        authorized_users: () => odataKey(id ?? ""),
        alternative_partners: () =>
          odataKey({ Hexagency: hexText(agency ?? ""), Hexscheme: hexText(scheme ?? ""), Hexid: hexText(id ?? "") }),
      }[category]();
      const res = await client.get(`${path}${key}`);
      return ctx.ok(res.data);
    },
  }),
];
