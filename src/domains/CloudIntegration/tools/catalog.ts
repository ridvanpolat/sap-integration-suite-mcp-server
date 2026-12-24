/**
 * src/domains/CloudIntegration/tools/catalog.ts
 *
 * sap_cpi_query_entities, sap_cpi_get_entity.
 */

import { z } from "zod";
import { sapObject, type Identifier, type IdentifierName } from "../../../core/agent-audit/identifiers.js";
import { defineTool } from "../../../core/tools.js";
import { hexText, odataEntityKey, odataKey, odataKeyValue } from "../../../core/odata.js";
import { pickFromCollection } from "../../../core/odata-pages.js";
import {
  CPI_ENTITY_KEYS,
  CpiQueryableEntities,
  TENANT_KEYSTORE,
  WITHOUT_QUERY_OPTIONS,
  resultLimit,
} from "../shared.js";

/** The entities whose key names one of SAP's main objects, with the property that does. */
const NAMED_BY_KEY: ReadonlyMap<unknown, readonly [IdentifierName, property: string]> = new Map([
  ["IntegrationPackages", [sapObject.package, "Id"]],
  ["IntegrationDesigntimeArtifacts", [sapObject.flow, "Id"]],
  ["IntegrationRuntimeArtifacts", [sapObject.flow, "Id"]],
  ["MessageProcessingLogs", [sapObject.message, "MessageGuid"]],
]);

const entityKey: Identifier = (id, { entity }) => {
  const [name, property] = NAMED_BY_KEY.get(entity) ?? [];
  return name && property ? [name, odataKeyValue(id, property) ?? ""] : ["targets.id", id];
};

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
    identifiers: { entity: "targets.entity" },
    handler: async (args, ctx) => {
      if (args.entity === "IntegrationDesigntimeArtifacts") {
        return ctx.fail(
          "NOT_AVAILABLE",
          "SAP offers no list of design-time artifacts across packages. List them per package: sap_cpi_manage_package with action list_artifacts, or sap_cpi_manage_designtime_artifact with action list and packageId.",
        );
      }
      const client = ctx.client;
      const query: Record<string, string | number | undefined> =
        args.entity === "KeystoreEntries" ? { ...TENANT_KEYSTORE } : {};

      if (WITHOUT_QUERY_OPTIONS.has(args.entity)) {
        const { filter, select, orderBy, expand, top, skip = 0, skiptoken } = args;
        const inlinecount = args.inlinecount === "allpages" ? args.inlinecount : undefined;
        const refused = Object.entries({ filter, select, orderBy, expand, inlinecount }).filter(([, value]) => value);
        if (refused.length > 0) {
          return ctx.fail(
            "INVALID_REQUEST",
            `SAP supports no query options for ${args.entity}; leave out ${refused.map(([name]) => name).join(", ")}. sap_cpi_manage_data_store narrows these lists by integration flow and data store.`,
          );
        }
        const path = `/api/v1/${args.entity}`;
        if (skiptoken) {
          const res = await client.get(path, { $skiptoken: skiptoken });
          return ctx.ok(res.data, res.hasMore);
        }
        const limit = Math.min(top ?? Number.MAX_SAFE_INTEGER, resultLimit(ctx));
        const page = await pickFromCollection(client, path, (_, index) => index >= skip, limit);
        return ctx.ok(page.data, page.hasMore);
      }

      if (args.filter) query["$filter"] = args.filter;
      if (args.select) query["$select"] = args.select;
      if (args.orderBy) query["$orderby"] = args.orderBy;
      if (args.top !== undefined) query["$top"] = args.top;
      if (args.skip !== undefined) query["$skip"] = args.skip;
      if (args.expand) query["$expand"] = args.expand;
      if (args.inlinecount) query["$inlinecount"] = args.inlinecount;
      if (args.skiptoken) query["$skiptoken"] = args.skiptoken;

      const res = await client.get(`/api/v1/${args.entity}`, query);
      return ctx.ok(res.data, res);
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
          "Entity technical ID (e.g. 'MyPackage'), or a composite predicate where SAP uses several keys (e.g. \"Id='Flow1',Version='active'\"). KeystoreEntries: the alias, or \"Hexalias='…'\"",
        ),
      select: z.string().optional().describe("OData $select comma-separated property names"),
      expand: z.string().optional().describe("OData $expand navigation properties"),
    },
    identifiers: { entity: "targets.entity", id: entityKey },
    handler: async (args, ctx) => {
      if (args.entity === "Partners") {
        return ctx.fail(
          "NOT_AVAILABLE",
          "SAP offers no request for a single partner. sap_cpi_manage_partner_directory with category partners and action get finds it in SAP's list.",
        );
      }
      const query: Record<string, string | undefined> = args.entity === "KeystoreEntries" ? { ...TENANT_KEYSTORE } : {};
      if (args.select) query["$select"] = args.select;
      if (args.expand) query["$expand"] = args.expand;

      // Plain ids and key predicates are parsed, checked against SAP's keys and re-serialized safely.
      const alias = args.entity === "KeystoreEntries" && !/[=(]/.test(args.id);
      const keySegment = alias ? odataKey(hexText(args.id)) : odataEntityKey(CPI_ENTITY_KEYS[args.entity], args.id);

      const res = await ctx.client.get(`/api/v1/${args.entity}${keySegment}`, query);
      return ctx.ok(res.data);
    },
  }),
];
