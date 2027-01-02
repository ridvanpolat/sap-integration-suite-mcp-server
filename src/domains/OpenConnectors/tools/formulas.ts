/**
 * src/domains/OpenConnectors/tools/formulas.ts
 *
 * sap_oc_manage_formula.
 */

import { z } from "zod";
import { target } from "../../../core/change-plan/state.js";
import { listOf } from "../../../core/schema.js";
import { defineTool } from "../../../core/tools.js";
import { executeFormulaAction, NEW_OBJECT, resolveOcPath } from "../shared.js";

export const formulasTools = [
  defineTool({
    name: "sap_oc_manage_formula",
    description:
      "Manage workflow formulas and automated executions in SAP Open Connectors: list formulas, inspect templates, manage instances, trigger executions, and inspect execution logs.",
    access: {
      field: "action",
      actions: {
        list: "read",
        get: "read",
        list_instances: "read",
        list_executions: "read",
        get_execution: "read",
        create: "write",
        update: "write",
        create_instance: "write",
        set_active: "write",
        execute: "write",
        delete: "destructive",
        delete_instance: "destructive",
      },
    },
    changes: {
      create: NEW_OBJECT,
      update: target({
        note: ({ method }) =>
          method === "PUT" ? "SAP replaces the whole formula with what this request sends." : undefined,
      }),
      delete: target(),
      create_instance: target({
        at: ({ formulaId }) => resolveOcPath(`formulas/${String(formulaId)}`),
        object: "the formula",
      }),
      set_active: target({
        at: ({ formulaId, instanceId }) =>
          resolveOcPath(`formulas/${String(formulaId)}/instances/${String(instanceId)}`),
      }),
      delete_instance: target(),
      execute: target({
        at: ({ instanceId }) => resolveOcPath(`formulas/instances/${String(instanceId)}`),
        object: "the formula instance",
      }),
    },
    openWorld: true,
    details: [
      "If SAP returns the steps of a run with it, `get_execution`, `list_executions` and `execute` say how each went: its status code, method and path, its error and whether it goes on. Whatever else a step has sent and received needs `MCP_ALLOW_PAYLOAD_ACCESS=true`. Without it `[PAYLOAD_ACCESS_DISABLED]` stands in its place, and a change that has these characters as a value is refused.",
    ],
    inputSchema: {
      action: z
        .enum([
          "list",
          "get",
          "create",
          "update",
          "delete",
          "list_instances",
          "create_instance",
          "set_active",
          "delete_instance",
          "execute",
          "list_executions",
          "get_execution",
        ])
        .describe("Formula action to perform"),
      formulaId: z.number().int().optional().describe("Numeric formula template ID"),
      instanceId: z.number().int().optional().describe("Numeric formula instance ID"),
      executionId: z.number().int().optional().describe("Numeric formula execution ID"),
      name: z.string().optional().describe("Formula or instance name"),
      description: z.string().optional().describe("Description"),
      active: z.boolean().optional().describe("Active status (true for a new formula or instance if you leave it out)"),
      trigger: z.record(z.string(), z.unknown()).optional().describe("Execution trigger payload"),
      configuration: z.record(z.string(), z.unknown()).optional().describe("Configuration variables map"),
      steps: listOf(z.record(z.string(), z.unknown()))
        .optional()
        .describe("Workflow steps list. An update replaces all steps with it"),
      triggers: listOf(z.record(z.string(), z.unknown()))
        .optional()
        .describe("Workflow triggers list. An update replaces all triggers with it"),
      where: z.string().optional().describe("CEQL filter"),
      pageSize: z.number().int().min(1).max(50).optional().describe("Max records to return"),
      nextPage: z.string().optional().describe("Pagination cursor token"),
    },
    identifiers: {
      formulaId: "targets.formula_id",
      instanceId: "targets.instance_id",
      executionId: "targets.execution_id",
    },
    handler: async (args, ctx) => {
      return await executeFormulaAction(ctx, args);
    },
  }),
];
