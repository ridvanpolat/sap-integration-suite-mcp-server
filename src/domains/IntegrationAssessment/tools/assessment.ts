/**
 * src/domains/IntegrationAssessment/tools/assessment.ts
 *
 * sap_ia_manage_request, sap_ia_manage_characteristic, sap_ia_manage_content.
 */

import { usedBy } from "../../../core/agent-audit/identifiers.js";
import { z } from "zod";
import { target, unchecked } from "../../../core/change-plan/state.js";
import { defineTool } from "../../../core/tools.js";
import { IA_PATHS, NEW_ENTITY, resolveIaPath, formatEntityKey } from "../shared.js";

/** The file in a base64 text, with or without line breaks. Node would skip whatever else is in it. */
function fileIn(base64: string): Buffer | undefined {
  const text = base64.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "");
  const file = Buffer.from(text, "base64");
  return file.toString("base64").replace(/=+$/, "") === text ? file : undefined;
}

export const assessmentTools = [
  defineTool({
    name: "sap_ia_manage_request",
    description: "Manage Integration Assessment requests, line items, and create structured interface requests.",
    access: {
      field: "action",
      actions: {
        create: "write",
        update: "write",
        patch: "write",
        create_interface_request: "write",
        delete: "destructive",
        delete_line_item: "destructive",
      },
    },
    changes: {
      create: NEW_ENTITY,
      update: target(),
      patch: target(),
      create_interface_request: target({
        at: ({ requestId }) => resolveIaPath(`Request${formatEntityKey(String(requestId))}`, IA_PATHS.ENTITIES),
        object: "the assessment request",
      }),
      delete: target(),
      delete_line_item: target(),
    },
    inputSchema: {
      action: z
        .enum(["create", "update", "patch", "delete", "create_interface_request", "delete_line_item"])
        .describe("Assessment request action to perform"),
      requestId: z
        .string()
        .optional()
        .describe("Technical ID of the Request (required for update, patch, delete, create_interface_request)"),
      name: z.string().optional().describe("Name of the request or interface request"),
      status: z.string().optional().describe("Status of the request (e.g. 'IN_PROGRESS', 'COMPLETED')"),
      lineItemId: z.string().optional().describe("Technical ID of the RequestLineItem (required for delete_line_item)"),
      styleId: z.string().optional().describe("Associated Style ID (for create_interface_request)"),
      sourceApplicationInstanceIds: z
        .array(z.string())
        .optional()
        .describe("Source ApplicationInstance IDs (for create_interface_request)"),
      targetApplicationInstanceIds: z
        .array(z.string())
        .optional()
        .describe("Target ApplicationInstance IDs (for create_interface_request)"),
      payload: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Custom JSON payload override for advanced request properties"),
    },
    identifiers: {
      requestId: usedBy(
        { action: ["update", "patch", "delete", "create_interface_request"] },
        "targets.assessment_request_id",
      ),
      lineItemId: usedBy({ action: ["delete_line_item"] }, "targets.line_item_id"),
      styleId: usedBy({ action: ["create_interface_request"] }, "targets.style_id"),
      sourceApplicationInstanceIds: usedBy(
        { action: ["create_interface_request"] },
        "targets.source_application_instance_ids",
      ),
      targetApplicationInstanceIds: usedBy(
        { action: ["create_interface_request"] },
        "targets.target_application_instance_ids",
      ),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "create") {
        const body: Record<string, unknown> = args.payload ? { ...args.payload } : {};
        if (args.name !== undefined) body["Name"] = args.name;
        if (args.status !== undefined) body["Status"] = args.status;

        const path = resolveIaPath("Request", IA_PATHS.ENTITIES);
        const res = await client.post(path, body);
        return ctx.ok(res.data);
      }

      if (args.action === "create_interface_request") {
        if (!args.name || !args.requestId) {
          return ctx.fail("INVALID_REQUEST", "name and requestId are required for action: create_interface_request");
        }

        const body: Record<string, unknown> = args.payload ? { ...args.payload } : {};
        body["Name"] = args.name;
        body["RequestId"] = args.requestId;
        if (args.styleId !== undefined) body["StyleId"] = args.styleId;
        if (args.sourceApplicationInstanceIds) {
          body["SourceApplicationInstances"] = args.sourceApplicationInstanceIds.map((id) => ({ Id: id }));
        }
        if (args.targetApplicationInstanceIds) {
          body["TargetApplicationInstances"] = args.targetApplicationInstanceIds.map((id) => ({ Id: id }));
        }

        const path = resolveIaPath("CreateInterfaceRequest", IA_PATHS.ENTITIES);
        const res = await client.post(path, body);
        return ctx.ok(res.data || { success: true, interfaceRequest: args.name });
      }

      if (args.action === "delete_line_item") {
        if (!args.lineItemId) {
          return ctx.fail("INVALID_REQUEST", "lineItemId is required for delete_line_item");
        }
        const key = formatEntityKey(args.lineItemId);
        const path = resolveIaPath(`RequestLineItem${key}`, IA_PATHS.ENTITIES);
        await client.delete(path);
        return ctx.ok({ success: true, deletedLineItemId: args.lineItemId });
      }

      if (!args.requestId) {
        return ctx.fail("INVALID_REQUEST", `requestId is required for action: ${String(args.action)}`);
      }

      const key = formatEntityKey(args.requestId);
      const path = resolveIaPath(`Request${key}`, IA_PATHS.ENTITIES);

      if (args.action === "update" || args.action === "patch") {
        const body: Record<string, unknown> = args.payload ? { ...args.payload } : {};
        if (args.name !== undefined) body["Name"] = args.name;
        if (args.status !== undefined) body["Status"] = args.status;

        const res = await client.patch(path, body);
        return ctx.ok(res.data || { success: true, updatedRequestId: args.requestId });
      }

      if (args.action === "delete") {
        await client.delete(path);
        return ctx.ok({ success: true, deletedRequestId: args.requestId });
      }

      return ctx.fail("INVALID_REQUEST", `Unsupported request action: ${String(args.action)}`);
    },
  }),
  defineTool({
    name: "sap_ia_manage_characteristic",
    description:
      "Manage ISA-M evaluation criteria including Key Characteristic Groups, Key Characteristics, and Characteristic Values.",
    access: { field: "action", actions: { create: "write", update: "write", delete: "destructive" } },
    changes: { create: NEW_ENTITY, update: target(), delete: target() },
    inputSchema: {
      entityType: z.enum(["group", "characteristic", "value"]).describe("Evaluation criteria entity type to manage"),
      action: z.enum(["create", "update", "delete"]).describe("Operation to execute"),
      id: z.string().optional().describe("Technical ID of the item (required for update and delete)"),
      name: z.string().optional().describe("Name of the characteristic group, characteristic, or value"),
      description: z.string().optional().describe("Description"),
      isSingle: z
        .boolean()
        .optional()
        .describe("Whether characteristic only allows a single value selection (for characteristics)"),
      groupId: z.string().optional().describe("Parent KeyCharacteristicGroup ID reference (for characteristics)"),
      characteristicId: z
        .string()
        .optional()
        .describe("Parent KeyCharacteristic ID reference (for characteristic values)"),
      payload: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Custom JSON payload override for advanced properties"),
    },
    identifiers: {
      entityType: "targets.entity_type",
      id: usedBy({ action: ["update", "delete"] }, "targets.id"),
      groupId: usedBy({ action: ["create"] }, "targets.group_id"),
      characteristicId: usedBy({ action: ["create"] }, "targets.characteristic_id"),
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const endpointMap = {
        group: "KeyCharacteristicGroup",
        characteristic: "KeyCharacteristic",
        value: "KeyCharacteristicValue",
      };
      const endpoint = endpointMap[args.entityType];

      if (args.action === "create") {
        const body: Record<string, unknown> = args.payload ? { ...args.payload } : {};
        if (args.name !== undefined) body["Name"] = args.name;
        if (args.description !== undefined) body["Description"] = args.description;
        if (args.isSingle !== undefined) body["IsSingle"] = args.isSingle;
        if (args.groupId !== undefined) body["KeyCharacteristicGroup"] = { Id: args.groupId };
        if (args.characteristicId !== undefined) {
          body["KeyCharacteristic"] = { Id: args.characteristicId };
        }

        const path = resolveIaPath(endpoint, IA_PATHS.ENTITIES);
        const res = await client.post(path, body);
        return ctx.ok(res.data);
      }

      if (!args.id) {
        return ctx.fail("INVALID_REQUEST", `id is required for action: ${String(args.action)}`);
      }

      const key = formatEntityKey(args.id);
      const path = resolveIaPath(`${endpoint}${key}`, IA_PATHS.ENTITIES);

      if (args.action === "update") {
        const body: Record<string, unknown> = args.payload ? { ...args.payload } : {};
        if (args.name !== undefined) body["Name"] = args.name;
        if (args.description !== undefined) body["Description"] = args.description;
        if (args.isSingle !== undefined) body["IsSingle"] = args.isSingle;

        const res = await client.patch(path, body);
        return ctx.ok(res.data || { success: true, updatedId: args.id, entityType: args.entityType });
      }

      if (args.action === "delete") {
        await client.delete(path);
        return ctx.ok({ success: true, deletedId: args.id, entityType: args.entityType });
      }

      return ctx.fail("INVALID_REQUEST", `Unsupported characteristic action: ${String(args.action)}`);
    },
  }),
  defineTool({
    name: "sap_ia_manage_content",
    description:
      "Export complete system content (entities & configurations) or import content packages into the Integration Assessment system.",
    access: { field: "action", actions: { export: "read", import: "destructive" } },
    changes: { import: unchecked("SAP says nothing about what an import would overwrite") },
    fileArguments: ["contentZipBase64"],
    inputSchema: {
      action: z
        .enum(["export", "import"])
        .describe("Content management action: export complete content or import content package"),
      contentZipBase64: z.string().optional().describe("Base64-encoded ZIP file string (required for import)"),
    },
    identifiers: {},
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (args.action === "export") {
        const path = resolveIaPath("ExportContent", IA_PATHS.MANAGEMENT);
        const res = await client.get(path, undefined, {
          Accept: "application/zip, application/json, */*",
        });
        return ctx.ok(typeof res.data === "string" ? { exportedContent: res.data } : res.data);
      }

      if (args.action === "import") {
        if (!args.contentZipBase64) {
          return ctx.fail("INVALID_REQUEST", "contentZipBase64 is required for action: import");
        }

        const file = fileIn(args.contentZipBase64);
        if (!file) return ctx.fail("INVALID_REQUEST", "contentZipBase64 isn't base64");

        const path = resolveIaPath("ImportContent", IA_PATHS.MANAGEMENT);
        const res = await client.post(path, file, undefined, {
          "Content-Type": "application/zip",
        });
        return ctx.ok(res.data || { success: true, imported: true });
      }

      return ctx.fail("INVALID_REQUEST", `Unsupported content action: ${String(args.action)}`);
    },
  }),
];
