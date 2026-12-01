/**
 * src/domains/CloudIntegration/tools/catalog.ts
 *
 * sap_cpi_query_entities, sap_cpi_get_entity.
 */

import { z } from "zod/v3";
import { defineTool } from "../../../core/tools.js";
import { odataKeyFromInput } from "../../../core/odata.js";
import { CpiQueryableEntities } from "../shared.js";

export const catalogTools = [
  defineTool({
    name: "sap_cpi_query_entities",
    description:
      "Query SAP Cloud Integration OData v2 collections with filtering, selecting, ordering, expanding, and pagination. Truncates results to protect context window.",
    access: { level: "read" },
    inputSchema: {
      entity: z.enum(CpiQueryableEntities).describe("The Cloud Integration entity collection to query"),
      filter: z
        .string()
        .optional()
        .describe("OData $filter expression (e.g. Status eq 'FAILED' or startswith(Id, 'CPI_'))"),
      select: z.string().optional().describe("OData $select comma-separated property names (e.g. Id,Name,Status)"),
      orderBy: z.string().optional().describe("OData $orderby expression (e.g. LogStart desc)"),
      top: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max number of entities to return (1-50, defaults to 20)"),
      skip: z.number().int().min(0).optional().describe("Number of entities to skip for pagination"),
      expand: z.string().optional().describe("OData $expand navigation property (e.g. IntegrationDesigntimeArtifacts)"),
      inlinecount: z.enum(["allpages", "none"]).optional().describe("Include total count in OData inlinecount"),
      skiptoken: z.string().optional().describe("OData $skiptoken pagination cursor"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const query: Record<string, string | number | undefined> = {};

      if (args.filter) query["$filter"] = args.filter;
      if (args.select) query["$select"] = args.select;
      if (args.orderBy) query["$orderby"] = args.orderBy;
      if (args.top !== undefined) query["$top"] = args.top;
      if (args.skip !== undefined) query["$skip"] = args.skip;
      if (args.expand) query["$expand"] = args.expand;
      if (args.inlinecount) query["$inlinecount"] = args.inlinecount;
      if (args.skiptoken) query["$skiptoken"] = args.skiptoken;

      const res = await client.get(`/api/v1/${args.entity}`, query);
      return ctx.ok(res.data, res.hasMore);
    },
  }),
  defineTool({
    name: "sap_cpi_get_entity",
    description: "Retrieve a single specific SAP Cloud Integration entity by technical ID or key predicate.",
    access: { level: "read" },
    inputSchema: {
      entity: z.enum(CpiQueryableEntities).describe("The Cloud Integration entity type"),
      id: z
        .string()
        .describe(
          "Entity technical ID (e.g. 'MyPackage') or composite predicate (e.g. \"Id='Flow1',Version='active'\")",
        ),
      select: z.string().optional().describe("OData $select comma-separated property names"),
      expand: z.string().optional().describe("OData $expand navigation properties"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const query: Record<string, string | undefined> = {};
      if (args.select) query["$select"] = args.select;
      if (args.expand) query["$expand"] = args.expand;

      // Plain ids and documented key predicates are parsed and re-serialized safely.
      const keySegment = odataKeyFromInput(args.id);

      const res = await client.get(`/api/v1/${args.entity}${keySegment}`, query);
      return ctx.ok(res.data);
    },
  }),
];
