/**
 * src/domains/IntegrationAssessment/tools/catalog.ts
 *
 * sap_ia_query_entities, sap_ia_get_entity.
 */

import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { IA_PATHS, resolveIaPath, formatEntityKey, IaQueryableEntities, navigationSegment } from "../shared.js";

export const catalogTools = [
  defineTool({
    name: "sap_ia_query_entities",
    description:
      "Query SAP Integration Assessment OData collections (Applications, Technologies, IntegrationPatterns, Requests, MessageFlows, Characteristics) with filtering, selecting, ordering, expanding, and pagination.",
    access: { level: "read" },
    inputSchema: {
      entity: z.enum(IaQueryableEntities).describe("The Integration Assessment entity collection to query"),
      filter: z
        .string()
        .optional()
        .describe("OData $filter expression (e.g. Status eq 'COMPLETED' or Name eq 'S4HANA')"),
      select: z.string().optional().describe("OData $select comma-separated property names (e.g. Id,Name,Status)"),
      orderBy: z.string().optional().describe("OData $orderby expression (e.g. ModifiedAt desc)"),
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
        .describe("OData $expand navigation property (e.g. Vendor, ApplicationInstances, RequestLineItems)"),
      inlinecount: z.enum(["allpages", "none"]).optional().describe("Include total count in OData inlinecount"),
      skiptoken: z.string().optional().describe("OData $skiptoken pagination cursor"),
    },
    identifiers: { entity: "targets.entity" },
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

      const path = resolveIaPath(args.entity, IA_PATHS.ENTITIES);
      const res = await client.get(path, query);
      return ctx.ok(res.data, res);
    },
  }),
  defineTool({
    name: "sap_ia_get_entity",
    description:
      "Retrieve a single specific SAP Integration Assessment entity by technical ID or key predicate, with optional navigation property traversal.",
    access: { level: "read" },
    inputSchema: {
      entity: z.enum(IaQueryableEntities).describe("The entity collection type"),
      id: z.string().describe("Technical ID or key predicate of the entity (e.g. '1001' or '(Id=...)')"),
      navigationProperty: z
        .string()
        .optional()
        .describe(
          "Optional navigation property to traverse (e.g. 'ApplicationInstances', 'Vendor', 'RequestLineItems', 'TechnologyStyles')",
        ),
      select: z.string().optional().describe("OData $select comma-separated property names"),
      expand: z.string().optional().describe("OData $expand navigation property names"),
    },
    identifiers: { entity: "targets.entity", id: "targets.id" },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const key = formatEntityKey(args.id);
      let path = resolveIaPath(`${args.entity}${key}`, IA_PATHS.ENTITIES);

      if (args.navigationProperty) {
        path += navigationSegment(args.entity, args.navigationProperty);
      }

      const query: Record<string, string | undefined> = {};
      if (args.select) query["$select"] = args.select;
      if (args.expand) query["$expand"] = args.expand;

      const res = await client.get(path, query);
      return ctx.ok(res.data, res.hasMore);
    },
  }),
];
