/**
 * src/domains/EdgeIntegrationCell/tools/catalog.ts
 *
 * sap_eic_query_entities.
 */

import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { EIC_PATHS, EicQueryableEntities, partnerDirectoryRoot } from "../shared.js";

export const catalogTools = [
  defineTool({
    name: "sap_eic_query_entities",
    description:
      "Query SAP Edge Integration Cell OData collections (Components, Jobs, MessageProcessingLogs, MessagingQueues, DataStores, Variables, PartnerDirectory) with filtering, selecting, ordering, and pagination.",
    access: { level: "read" },
    inputSchema: {
      entity: z.enum(EicQueryableEntities).describe("The Edge Integration Cell entity collection to query"),
      filter: z
        .string()
        .optional()
        .describe("OData $filter expression (e.g. Status eq 'FAILED' or OverallStatus eq 'ERROR')"),
      select: z
        .string()
        .optional()
        .describe("OData $select comma-separated property names (e.g. ID,Name,OverallStatus)"),
      orderBy: z.string().optional().describe("OData $orderby expression (e.g. LogEnd desc or Name asc)"),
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
        .describe("OData $expand navigation property (e.g. Pods, Schedule, RuntimeParameters)"),
      inlinecount: z.enum(["allpages", "none"]).optional().describe("Include total count in OData v2 inlinecount"),
      count: z.boolean().optional().describe("OData v4 $count parameter to include total record count"),
    },
    identifiers: { entity: "targets.entity" },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const query: Record<string, string | number | boolean | undefined> = {};

      if (args.filter) query["$filter"] = args.filter;
      if (args.select) query["$select"] = args.select;
      if (args.orderBy) query["$orderby"] = args.orderBy;
      if (args.top !== undefined) query["$top"] = args.top;
      if (args.skip !== undefined) query["$skip"] = args.skip;
      if (args.expand) query["$expand"] = args.expand;
      if (args.inlinecount) query["$inlinecount"] = args.inlinecount;
      if (args.count !== undefined) query["$count"] = args.count;

      let basePath: string;
      switch (args.entity) {
        case "Components":
        case "Jobs":
          basePath = EIC_PATHS.COMPONENTS_JOBS;
          break;
        case "AlternativePartners":
        case "AuthorizedUsers":
        case "BinaryParameters":
        case "StringParameters":
        case "Partners":
          basePath = partnerDirectoryRoot(ctx.config);
          break;
        default:
          basePath = EIC_PATHS.LOCAL_CORE;
          break;
      }

      const path = `${basePath}/${args.entity}`;
      const res = await client.get(path, query);
      return ctx.ok(res.data, res);
    },
  }),
];
