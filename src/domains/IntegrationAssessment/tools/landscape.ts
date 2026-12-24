/**
 * src/domains/IntegrationAssessment/tools/landscape.ts
 *
 * sap_ia_manage_application, sap_ia_manage_technology.
 */

import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { IA_PATHS, resolveIaPath, formatEntityKey } from "../shared.js";

export const landscapeTools = [
  defineTool({
    name: "sap_ia_manage_application",
    description:
      "Manage landscape business applications, application instances, and software vendors in SAP Integration Assessment.",
    access: { field: "action", actions: { create: "write", update: "write", delete: "destructive" } },
    inputSchema: {
      entityType: z.enum(["application", "application_instance", "vendor"]).describe("Entity type to manage"),
      action: z.enum(["create", "update", "delete"]).describe("Operation to execute"),
      id: z.string().optional().describe("Technical ID of the entity (required for update and delete)"),
      name: z.string().optional().describe("Name of the application, application instance, or vendor"),
      description: z.string().optional().describe("Description (for application instances)"),
      apiHubId: z.string().optional().describe("API Business Hub ID (for applications)"),
      vendorId: z.string().optional().describe("Associated Vendor ID reference (for applications)"),
      applicationId: z.string().optional().describe("Parent Application ID reference (for application instances)"),
      deploymentModelId: z.string().optional().describe("DeploymentModel ID reference (for application instances)"),
      payload: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Custom JSON payload override for advanced properties"),
    },
    identifiers: {
      entityType: "targets.entity_type",
      id: "targets.id",
      vendorId: "targets.vendor_id",
      applicationId: "targets.application_id",
      deploymentModelId: "targets.deployment_model_id",
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const endpointMap = {
        application: "Application",
        application_instance: "ApplicationInstance",
        vendor: "Vendor",
      };
      const endpoint = endpointMap[args.entityType];

      if (args.action === "create") {
        const body: Record<string, unknown> = args.payload ? { ...args.payload } : {};
        if (args.name !== undefined) body["Name"] = args.name;

        if (args.entityType === "application") {
          if (args.apiHubId !== undefined) body["ApiHubId"] = args.apiHubId;
          if (args.vendorId !== undefined) body["Vendor"] = { Id: args.vendorId };
        } else if (args.entityType === "application_instance") {
          if (args.description !== undefined) body["Description"] = args.description;
          if (args.applicationId !== undefined) body["Application"] = { Id: args.applicationId };
          if (args.deploymentModelId !== undefined) body["DeploymentModel"] = { Id: args.deploymentModelId };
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
        if (args.apiHubId !== undefined) body["ApiHubId"] = args.apiHubId;

        const res = await client.patch(path, body);
        return ctx.ok(res.data || { success: true, updatedId: args.id, entityType: args.entityType });
      }

      if (args.action === "delete") {
        await client.delete(path);
        return ctx.ok({ success: true, deletedId: args.id, entityType: args.entityType });
      }

      return ctx.fail("INVALID_REQUEST", `Unsupported application action: ${String(args.action)}`);
    },
  }),
  defineTool({
    name: "sap_ia_manage_technology",
    description:
      "Manage integration technologies, technology instances, and architectural links (domains, styles, key characteristics) in SAP Integration Assessment.",
    access: { field: "action", actions: { create: "write", update: "write", delete: "destructive" } },
    inputSchema: {
      entityType: z
        .enum([
          "technology",
          "technology_instance",
          "technology_domain",
          "technology_style",
          "technology_key_characteristic",
        ])
        .describe("Technology entity type to manage"),
      action: z.enum(["create", "update", "delete"]).describe("Operation to execute"),
      id: z.string().optional().describe("Technical ID of the entity (required for update and delete)"),
      name: z.string().optional().describe("Name of the technology or technology instance"),
      description: z.string().optional().describe("Description (for technology key characteristics)"),
      technologyId: z.string().optional().describe("Parent Technology ID reference"),
      vendorId: z.string().optional().describe("Vendor ID reference (for technologies)"),
      domainId: z.string().optional().describe("Domain ID reference (for technology domains)"),
      styleId: z.string().optional().describe("Style ID reference (for technology styles)"),
      deploymentModelId: z.string().optional().describe("DeploymentModel ID reference (for technology instances)"),
      keyCharacteristicValueId: z
        .string()
        .optional()
        .describe("KeyCharacteristicValue ID reference (for technology key characteristics)"),
      recommendationDegreeId: z
        .string()
        .optional()
        .describe("RecommendationDegree ID reference (for technology key characteristics)"),
      payload: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("Custom JSON payload override for advanced properties"),
    },
    identifiers: {
      entityType: "targets.entity_type",
      id: "targets.id",
      technologyId: "targets.technology_id",
      vendorId: "targets.vendor_id",
      domainId: "targets.domain_id",
      styleId: "targets.style_id",
      deploymentModelId: "targets.deployment_model_id",
      keyCharacteristicValueId: "targets.key_characteristic_value_id",
      recommendationDegreeId: "targets.recommendation_degree_id",
    },
    handler: async (args, ctx) => {
      const client = ctx.client;
      const endpointMap = {
        technology: "Technology",
        technology_instance: "TechnologyInstance",
        technology_domain: "TechnologyDomain",
        technology_style: "TechnologyStyle",
        technology_key_characteristic: "TechnologyKeyCharacteristic",
      };
      const endpoint = endpointMap[args.entityType];

      if (args.action === "create") {
        const body: Record<string, unknown> = args.payload ? { ...args.payload } : {};
        if (args.name !== undefined) body["Name"] = args.name;
        if (args.description !== undefined) body["Description"] = args.description;
        if (args.technologyId !== undefined) body["Technology"] = { Id: args.technologyId };
        if (args.vendorId !== undefined) body["Vendor"] = { Id: args.vendorId };
        if (args.domainId !== undefined) body["Domain"] = { Id: args.domainId };
        if (args.styleId !== undefined) body["Style"] = { Id: args.styleId };
        if (args.deploymentModelId !== undefined) body["DeploymentModel"] = { Id: args.deploymentModelId };
        if (args.keyCharacteristicValueId !== undefined) {
          body["KeyCharacteristicValue"] = { Id: args.keyCharacteristicValueId };
        }
        if (args.recommendationDegreeId !== undefined) {
          body["RecommendationDegree"] = { Id: args.recommendationDegreeId };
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

        const res = await client.patch(path, body);
        return ctx.ok(res.data || { success: true, updatedId: args.id, entityType: args.entityType });
      }

      if (args.action === "delete") {
        await client.delete(path);
        return ctx.ok({ success: true, deletedId: args.id, entityType: args.entityType });
      }

      return ctx.fail("INVALID_REQUEST", `Unsupported technology action: ${String(args.action)}`);
    },
  }),
];
