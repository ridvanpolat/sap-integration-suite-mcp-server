/**
 * src/domains/EdgeIntegrationCell/tools/stores.ts
 *
 * sap_eic_manage_data_stores.
 */

import { sapObject, usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { odataKey } from "../../../core/odata.js";
import { EIC_PATHS } from "../shared.js";

export const storesTools = [
  defineTool({
    name: "sap_eic_manage_data_stores",
    description: "Inspect edge Data Stores, Data Store Entries, Variables, and download stored payloads ($value).",
    access: {
      level: "read",
      payload: { field: "action", values: ["get_entry_payload", "get_variable_payload"] },
    },
    inputSchema: {
      action: z
        .enum([
          "list_data_stores",
          "get_data_store",
          "list_entries",
          "get_entry",
          "get_entry_payload",
          "list_variables",
          "get_variable",
          "get_variable_payload",
        ])
        .describe("Action on data stores or variables"),
      dataStoreName: z.string().optional().describe("Data store name"),
      integrationFlow: z.string().optional().describe("Integration Flow ID"),
      type: z
        .string()
        .optional()
        .default("default")
        .describe(
          "Data store type as the lists show it (defaults to 'default'); pass an empty string for a store without a type",
        ),
      entryId: z.string().optional().describe("Data store entry ID"),
      variableName: z.string().optional().describe("Variable name"),
      overdueOnly: z.boolean().optional().describe("Filter for overdue messages/entries only"),
      messageId: z.string().optional().describe("Filter data store entries by message ID"),
    },
    identifiers: {
      dataStoreName: usedBy(
        { action: ["get_data_store", "list_entries", "get_entry", "get_entry_payload"] },
        "targets.data_store_name",
      ),
      integrationFlow: usedBy(
        {
          action: [
            "get_data_store",
            "list_entries",
            "get_entry",
            "get_entry_payload",
            "get_variable",
            "get_variable_payload",
          ],
        },
        sapObject.flow,
      ),
      type: usedBy(
        { action: ["get_data_store", "list_entries", "get_entry", "get_entry_payload"] },
        "targets.data_store_type",
      ),
      entryId: usedBy({ action: ["get_entry", "get_entry_payload"] }, "targets.entry_id"),
      variableName: usedBy({ action: ["get_variable", "get_variable_payload"] }, "targets.variable_name"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const base = EIC_PATHS.LOCAL_CORE;
      const dsName = args.dataStoreName ?? "";
      const iflow = args.integrationFlow ?? "";
      const dsType = args.type ?? "default";
      const eId = args.entryId ?? "";
      const vName = args.variableName ?? "";

      switch (args.action) {
        case "list_data_stores": {
          const q: Record<string, string | undefined> = {};
          if (args.overdueOnly !== undefined) q["overdueonly"] = String(args.overdueOnly);
          return ctx.ok((await client.get(`${base}/DataStores`, q)).data);
        }
        case "get_data_store": {
          if (!dsName || !iflow) return ctx.fail("INVALID_REQUEST", "dataStoreName and integrationFlow required");
          return ctx.ok(
            (
              await client.get(
                `${base}/DataStores${odataKey({ DataStoreName: dsName, IntegrationFlow: iflow, Type: dsType })}`,
              )
            ).data,
          );
        }
        case "list_entries": {
          const q: Record<string, string | undefined> = {};
          if (args.overdueOnly !== undefined) q["overdueonly"] = String(args.overdueOnly);
          if (args.messageId) q["messageid"] = args.messageId;
          const path =
            dsName && iflow
              ? `${base}/DataStores${odataKey({ DataStoreName: dsName, IntegrationFlow: iflow, Type: dsType })}/Entries`
              : `${base}/DataStoreEntries`;
          return ctx.ok((await client.get(path, q)).data);
        }
        case "get_entry": {
          if (!eId || !dsName || !iflow)
            return ctx.fail("INVALID_REQUEST", "entryId, dataStoreName, and integrationFlow required");
          return ctx.ok(
            (
              await client.get(
                `${base}/DataStoreEntries${odataKey({ Id: eId, DataStoreName: dsName, IntegrationFlow: iflow, Type: dsType })}`,
              )
            ).data,
          );
        }
        case "get_entry_payload": {
          if (!eId || !dsName || !iflow)
            return ctx.fail("INVALID_REQUEST", "entryId, dataStoreName, and integrationFlow required");
          return ctx.ok(
            (
              await client.get(
                `${base}/DataStoreEntries${odataKey({ Id: eId, DataStoreName: dsName, IntegrationFlow: iflow, Type: dsType })}/$value`,
              )
            ).data,
          );
        }
        case "list_variables":
          return ctx.ok((await client.get(`${base}/Variables`)).data);
        case "get_variable": {
          if (!vName || !iflow) return ctx.fail("INVALID_REQUEST", "variableName and integrationFlow required");
          return ctx.ok(
            (await client.get(`${base}/Variables${odataKey({ VariableName: vName, IntegrationFlow: iflow })}`)).data,
          );
        }
        case "get_variable_payload": {
          if (!vName || !iflow) return ctx.fail("INVALID_REQUEST", "variableName and integrationFlow required");
          return ctx.ok(
            (await client.get(`${base}/Variables${odataKey({ VariableName: vName, IntegrationFlow: iflow })}/$value`))
              .data,
          );
        }
      }
    },
  }),
];
