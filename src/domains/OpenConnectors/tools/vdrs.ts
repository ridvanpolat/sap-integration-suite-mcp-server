/**
 * src/domains/OpenConnectors/tools/vdrs.ts
 *
 * sap_oc_manage_vdr.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { OTHER_FIELDS_UNKNOWN, target } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { pathSegment } from "../../../core/odata.js";
import { listOf } from "../../../core/schema.js";
import { NEW_OBJECT, resolveOcPath } from "../shared.js";

/** For a call that makes something from a VDR, or for one. */
const vdrState = target({
  at: ({ vdrId }) => resolveOcPath(`vdrs/${pathSegment(String(vdrId))}`),
  object: "the VDR",
});

export const vdrsTools = [
  defineTool({
    name: "sap_oc_manage_vdr",
    description:
      "Manage Common Resources (Virtual Data Resources - VDR) and field transformations in SAP Open Connectors: list canonical models, create/update VDRs, clone definitions, manage vendor transformations, and export VDR schemas.",
    access: {
      field: "action",
      actions: {
        list: "read",
        get: "read",
        list_transformations: "read",
        export: "read",
        create: "write",
        update: "write",
        clone: "write",
        create_transformation: "write",
        delete: "destructive",
        delete_transformation: "destructive",
      },
    },
    changes: {
      create: NEW_OBJECT,
      update: target({ note: OTHER_FIELDS_UNKNOWN }),
      delete: target(),
      clone: vdrState,
      create_transformation: vdrState,
      delete_transformation: target(),
    },
    inputSchema: {
      action: z
        .enum([
          "list",
          "get",
          "create",
          "update",
          "delete",
          "clone",
          "list_transformations",
          "create_transformation",
          "delete_transformation",
          "export",
        ])
        .describe("VDR action to perform"),
      vdrId: z
        .string()
        .optional()
        .describe(
          "VDR technical ID (required for get, update, delete, clone, list_transformations, create_transformation)",
        ),
      vdrName: z
        .string()
        .optional()
        .describe("Canonical object name (e.g. 'my-contacts', 'my-orders') — required for create or export"),
      transformationId: z.string().optional().describe("Transformation ID (required for delete_transformation)"),
      targetVdrName: z
        .string()
        .optional()
        .describe("Target VDR name when cloning (the vdrId with _clone at its end if you leave it out)"),
      fields: listOf(z.record(z.string(), z.unknown()))
        .optional()
        .describe("Field definitions list for VDR creation/update"),
      transformationPayload: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Transformation payload mapping vendor fields to VDR fields"),
      where: z.string().optional().describe("CEQL search filter"),
      pageSize: z.number().int().min(1).max(50).optional().describe("Max number of records to return"),
      nextPage: z.string().optional().describe("Pagination cursor token"),
    },
    identifiers: {
      vdrId: usedBy(
        {
          action: [
            "get",
            "update",
            "delete",
            "clone",
            "list_transformations",
            "create_transformation",
            "delete_transformation",
          ],
        },
        "targets.vdr_id",
      ),
      vdrName: usedBy({ action: ["create", "update", "export"] }, "targets.vdr_name"),
      transformationId: usedBy({ action: ["delete_transformation"] }, "targets.transformation_id"),
      targetVdrName: usedBy({ action: ["clone"] }, "targets.target_vdr_name"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "list") {
        const query: Record<string, string | number | undefined> = {};
        if (args.where) query["where"] = args.where;
        if (args.pageSize !== undefined) query["pageSize"] = args.pageSize;
        if (args.nextPage) query["nextPage"] = args.nextPage;

        const res = await client.get(resolveOcPath("vdrs"), query);
        return ctx.ok(res.data, res.hasMore);
      }

      if (args.action === "create") {
        if (!args.vdrName) {
          return ctx.fail("INVALID_REQUEST", "vdrName is required for create action");
        }
        const body: Record<string, unknown> = {
          objectName: args.vdrName,
          fields: args.fields ?? [],
        };
        const res = await client.post(resolveOcPath("vdrs"), body);
        return ctx.ok(res.data);
      }

      if (args.action === "export") {
        if (!args.vdrName) {
          return ctx.fail("INVALID_REQUEST", "vdrName is required for export action");
        }
        const encoded = pathSegment(args.vdrName);
        const res = await client.get(resolveOcPath(`vdrs/${encoded}/export`));
        return ctx.ok(res.data);
      }

      if (!args.vdrId) {
        return ctx.fail("INVALID_REQUEST", `vdrId is required for action: ${String(args.action)}`);
      }

      const encodedId = pathSegment(args.vdrId);

      switch (args.action) {
        case "get": {
          const res = await client.get(resolveOcPath(`vdrs/${encodedId}`));
          return ctx.ok(res.data);
        }
        case "update": {
          const body: Record<string, unknown> = {};
          if (args.vdrName) body["objectName"] = args.vdrName;
          if (args.fields) body["fields"] = args.fields;

          const res = await client.put(resolveOcPath(`vdrs/${encodedId}`), body);
          return ctx.ok(res.data || { success: true, updatedVdrId: args.vdrId });
        }
        case "delete": {
          await client.delete(resolveOcPath(`vdrs/${encodedId}`));
          return ctx.ok({ success: true, deletedVdrId: args.vdrId });
        }
        case "clone": {
          const body = { objectName: args.targetVdrName ?? `${args.vdrId}_clone` };
          const res = await client.post(resolveOcPath(`vdrs/${encodedId}/clone`), body);
          return ctx.ok(res.data);
        }
        case "list_transformations": {
          const res = await client.get(resolveOcPath(`vdrs/${encodedId}/transformations`));
          return ctx.ok(res.data, res.hasMore);
        }
        case "create_transformation": {
          const body = args.transformationPayload ?? {};
          const res = await client.post(resolveOcPath(`vdrs/${encodedId}/transformations`), body);
          return ctx.ok(res.data);
        }
        case "delete_transformation": {
          if (!args.transformationId) {
            return ctx.fail("INVALID_REQUEST", "transformationId is required for delete_transformation");
          }
          const encodedTrans = pathSegment(args.transformationId);
          await client.delete(resolveOcPath(`vdrs/${encodedId}/transformations/${encodedTrans}`));
          return ctx.ok({ success: true, deletedTransformationId: args.transformationId });
        }
        default:
          return ctx.fail("INVALID_REQUEST", `Unsupported VDR action: ${String(args.action)}`);
      }
    },
  }),
];
