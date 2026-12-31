/**
 * src/domains/APIManagement/tools/catalog.ts
 *
 * sap_apim_query_entities.
 */

import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { resolvePath, ApimQueryableEntities } from "../shared.js";

export const catalogTools = [
  defineTool({
    name: "sap_apim_query_entities",
    description:
      "Query SAP API Management OData collections (APIProxies, APIProducts, APIProviders, Applications, Developers, KeyMapEntries, CertificateStores) with filtering, selecting, ordering, and expanding.",
    access: { level: "read" },
    inputSchema: {
      entity: z.enum(ApimQueryableEntities).describe("The API Management entity collection to query"),
      filter: z
        .string()
        .optional()
        .describe("OData $filter expression (e.g. life_cycle eq 'published' or status_code eq 'active')"),
      select: z
        .string()
        .optional()
        .describe("OData $select comma-separated property names (e.g. name,title,life_cycle)"),
      orderBy: z.string().optional().describe("OData $orderby expression (e.g. name asc or published_at desc)"),
      top: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max number of entities to return (1-50, defaults to 20)"),
      skip: z.number().int().min(0).optional().describe("Number of entities to skip for pagination"),
      expand: z
        .string()
        .optional()
        .describe("OData $expand navigation property (e.g. proxyEndPoints, apiProxies, keyMapEntryValues)"),
    },
    identifiers: { entity: "targets.entity" },
    handler: async (args, ctx) => {
      if (args.entity === "Subscriptions" || args.entity === "RatePlans") {
        return ctx.fail(
          "NOT_AVAILABLE",
          `SAP offers no request that lists ${args.entity}. Subscriptions show up as the products of an application (sap_apim_manage_application, action list_products).`,
        );
      }
      const client = ctx.client;
      const query: Record<string, string | number | undefined> = {};

      if (args.filter) query["$filter"] = args.filter;
      if (args.select) query["$select"] = args.select;
      if (args.orderBy) query["$orderby"] = args.orderBy;
      if (args.top !== undefined) query["$top"] = args.top;
      if (args.skip !== undefined) query["$skip"] = args.skip;
      if (args.expand) query["$expand"] = args.expand;

      const res = await client.get(resolvePath(args.entity), query);
      return ctx.ok(res.data, res.hasMore);
    },
  }),
];
