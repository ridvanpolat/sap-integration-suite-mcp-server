/**
 * src/domains/OpenConnectors/shared.ts
 *
 * Paths, enums and helpers shared by the OpenConnectors tool groups.
 */

import { unchecked } from "../../core/change-plan/state.js";
import type { SapClient } from "../../core/http/types.js";
import type { ToolContext } from "../../core/tools.js";
import type { McpToolResult } from "../../core/errors.js";

// ---------------------------------------------------------------------------
// Base Paths & Path Resolution
// ---------------------------------------------------------------------------

export const OC_PATHS = {
  BASE: "/elements/api-v2",
} as const;

export function resolveOcPath(endpoint: string, defaultBase: string = OC_PATHS.BASE): string {
  if (endpoint.startsWith("http://") || endpoint.startsWith("https://") || endpoint.startsWith("/elements/api-v2")) {
    return endpoint;
  }
  return `${defaultBase}/${endpoint.replace(/^\/+/, "")}`;
}

/** For the plan of a call that creates something (docs/adr/0021). */
export const NEW_OBJECT = unchecked(
  "Open Connectors gives a new object its ID, so nothing can be read before it is there",
);

/** The page of a list that a call asks for. */
export function pageQuery({
  pageSize,
  nextPage,
}: {
  readonly pageSize?: number | undefined;
  readonly nextPage?: string | undefined;
}): Record<string, string | number> {
  return { ...(pageSize !== undefined && { pageSize }), ...(nextPage && { nextPage }) };
}

// ---------------------------------------------------------------------------
// Formula Helper
// ---------------------------------------------------------------------------

export interface FormulaArgs {
  action: string;
  formulaId?: number;
  instanceId?: number;
  executionId?: number;
  name?: string;
  description?: string;
  active?: boolean;
  trigger?: Record<string, unknown>;
  configuration?: Record<string, unknown>;
  steps?: Array<Record<string, unknown>>;
  triggers?: Array<Record<string, unknown>>;
  where?: string;
  pageSize?: number;
  nextPage?: string;
}

/** What an update with PUT replaces (`UpdateFormula` in SAP's definition). */
const FORMULA_FIELDS = ["name", "description", "active", "configuration", "steps", "triggers"] as const;

const withoutId = (part: unknown): unknown => {
  if (typeof part !== "object" || part === null) return part;
  return Object.fromEntries(Object.entries(part).filter(([field]) => field !== "id"));
};

/** A formula as SAP has it, in the form that an update takes: the IDs of its parts are no fields there. */
async function savedFormula(client: SapClient, path: string): Promise<Record<string, unknown>> {
  const { data } = await client.get<Record<string, unknown> | null>(path);
  const fields = FORMULA_FIELDS.map((field) => [field, data?.[field]] as const);
  return Object.fromEntries(
    fields.map(([field, value]) => [field, Array.isArray(value) ? value.map(withoutId) : (value ?? undefined)]),
  );
}

export async function executeFormulaAction(ctx: ToolContext, args: FormulaArgs): Promise<McpToolResult> {
  const client = ctx.client;
  // Only for lists: a change doesn't look at it, so that its plan can say that it doesn't count.
  const listQuery = () => ({
    ...(args.where && { where: args.where }),
    ...pageQuery(args),
  });

  switch (args.action) {
    case "list": {
      const res = await client.get(resolveOcPath("formulas"), listQuery());
      return ctx.ok(res.data, res.hasMore);
    }
    case "create": {
      if (!args.name) return ctx.fail("INVALID_REQUEST", "name is required for create");
      const res = await client.post(resolveOcPath("formulas"), {
        name: args.name,
        active: args.active ?? true,
        description: args.description ?? "",
        steps: args.steps ?? [],
        triggers: args.triggers ?? [],
      });
      return ctx.ok(res.data);
    }
    case "execute": {
      if (!args.instanceId) return ctx.fail("INVALID_REQUEST", "instanceId is required for execute");
      const res = await client.post(
        resolveOcPath(`formulas/instances/${args.instanceId}/executions`),
        args.trigger ?? {},
      );
      return ctx.ok(res.data);
    }
    case "list_executions": {
      if (!args.instanceId) return ctx.fail("INVALID_REQUEST", "instanceId is required for list_executions");
      const res = await client.get(resolveOcPath(`formulas/instances/${args.instanceId}/executions`), listQuery());
      return ctx.ok(res.data, res.hasMore);
    }
    case "get_execution": {
      if (!args.executionId) return ctx.fail("INVALID_REQUEST", "executionId is required for get_execution");
      const res = await client.get(resolveOcPath(`formulas/instances/executions/${args.executionId}`));
      return ctx.ok(res.data);
    }
    case "set_active": {
      if (!args.formulaId || !args.instanceId || args.active === undefined) {
        return ctx.fail(
          "INVALID_REQUEST",
          "formulaId, instanceId and active boolean are required for set_active: SAP addresses an instance through its formula",
        );
      }
      const p = resolveOcPath(`formulas/${args.formulaId}/instances/${args.instanceId}/active`);
      const res = args.active ? await client.put(p) : (await client.delete(p), null);
      return ctx.ok(res?.data || { success: true, instanceId: args.instanceId, active: args.active });
    }
    case "delete_instance": {
      if (!args.formulaId || !args.instanceId) {
        return ctx.fail(
          "INVALID_REQUEST",
          "formulaId and instanceId are required for delete_instance: SAP addresses an instance through its formula",
        );
      }
      await client.delete(resolveOcPath(`formulas/${args.formulaId}/instances/${args.instanceId}`));
      return ctx.ok({ success: true, deletedInstanceId: args.instanceId });
    }
    case "get": {
      if (!args.formulaId) return ctx.fail("INVALID_REQUEST", "formulaId is required for get");
      const res = await client.get(resolveOcPath(`formulas/${args.formulaId}`));
      return ctx.ok(res.data);
    }
    case "update": {
      if (!args.formulaId) return ctx.fail("INVALID_REQUEST", "formulaId is required for update");
      const { formulaId, name, description, active, steps, triggers } = args;
      const path = resolveOcPath(`formulas/${formulaId}`);
      const named = Object.entries({ name, description, active, steps, triggers }).filter(
        ([, value]) => value !== undefined,
      );
      const body = Object.fromEntries(named);
      // SAP changes single fields with PATCH, but not the steps and triggers. PUT replaces the whole formula.
      const res =
        steps || triggers
          ? await client.put(path, { ...(await savedFormula(client, path)), ...body })
          : await client.patch(path, body);
      return ctx.ok(res.data || { success: true, updatedFormulaId: formulaId });
    }
    case "delete": {
      if (!args.formulaId) return ctx.fail("INVALID_REQUEST", "formulaId is required for delete");
      await client.delete(resolveOcPath(`formulas/${args.formulaId}`));
      return ctx.ok({ success: true, deletedFormulaId: args.formulaId });
    }
    case "list_instances": {
      if (!args.formulaId) return ctx.fail("INVALID_REQUEST", "formulaId is required for list_instances");
      const res = await client.get(resolveOcPath(`formulas/${args.formulaId}/instances`), listQuery());
      return ctx.ok(res.data, res.hasMore);
    }
    case "create_instance": {
      if (!args.formulaId || !args.name) {
        return ctx.fail("INVALID_REQUEST", "formulaId and name are required for create_instance");
      }
      const res = await client.post(resolveOcPath(`formulas/${args.formulaId}/instances`), {
        name: args.name,
        active: args.active ?? true,
        configuration: args.configuration ?? {},
      });
      return ctx.ok(res.data);
    }
    default:
      return ctx.fail("INVALID_REQUEST", `Unsupported formula action: ${String(args.action)}`);
  }
}
