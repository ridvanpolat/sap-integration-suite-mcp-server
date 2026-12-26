/**
 * src/core/change-plan/plan-tool.ts
 *
 * sap_plan_change: shows what a change would do, and does nothing (docs/adr/0021, section 1). It is there
 * on a read-only deployment as well, so that one deployment can plan with a service key that reads and
 * another one can apply.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { EnvConfig } from "../../config/env.js";
import { classifyAccess, describeAction, type AccessLimits } from "../access.js";
import { authorizePayload, authorizeTool } from "../authorize.js";
import type { SapApiClient } from "../http/client.js";
import { defineTool, registerTool, type ToolDefinition, type ToolPolicy, type ToolTelemetry } from "../tools.js";
import { restrictTool } from "../visibility.js";
import { observe, requestDigest, shownFields, type ChangeCall } from "./plan.js";
import { planData, planOutput } from "./plan-output.js";
import { PLAN_TOOL_NAME } from "./state.js";

/** A tool of a configured service. */
export interface ServiceTool {
  readonly definition: ToolDefinition;
  readonly service: string;
  readonly client: () => SapApiClient;
}

/** Whether a deployment with this list of tools and payload access could make a change with the tool. */
export function canChange(definition: ToolDefinition, policy: Pick<ToolPolicy, "payloadAccess" | "allowedTools">) {
  const limits: AccessLimits = { maxLevel: "destructive", payload: policy.payloadAccess, tools: policy.allowedTools };
  const access = restrictTool(definition, limits)?.access;
  if (!access) return false;
  if ("level" in access) return access.level !== "read";
  const levels = "field" in access ? Object.values(access.actions) : access.levels;
  return levels.some((level) => level !== "read");
}

function planTool(tools: ReadonlyMap<string, ServiceTool>, policy: ToolPolicy, config: EnvConfig | undefined) {
  const names = [...tools.keys()] as [string, ...string[]];
  return defineTool({
    name: PLAN_TOOL_NAME,
    description:
      "Shows what a change would do before anybody makes it, and changes nothing: the object as it is in SAP now, what the change would touch, and a digest that stands for exactly this change in this state. Use it before a write or destructive call, and to get the plan that a person approves.",
    access: { level: "read" },
    inputSchema: {
      tool: z.enum(names).describe("The tool that would make the change"),
      arguments: z.record(z.string(), z.unknown()).describe("Its arguments, exactly as the call would have them"),
    },
    outputSchema: planOutput,
    identifiers: { tool: "targets.planned_tool" },
    serviceOf: (args) => tools.get(String(args["tool"]))?.service,
    handler: async ({ tool: name, arguments: sent }, ctx) => {
      const tool = tools.get(name);
      if (!tool) return ctx.fail("INVALID_REQUEST", "No tool with this name can be planned");
      const { definition, service } = tool;
      const parsed = z.object(definition.inputSchema).safeParse(sent);
      if (!parsed.success) {
        const problems = parsed.error.issues.map(({ path, message }) => `${path.join(".") || "arguments"}: ${message}`);
        const text = `The arguments don't fit ${name}: ${problems.join(", ")}`;
        return ctx.fail("INVALID_REQUEST", text, { quoted: true });
      }
      const args = parsed.data as Readonly<Record<string, unknown>>;
      const access = classifyAccess(definition.access, args);
      const action = describeAction(definition.access, args);
      if (access === "read") return ctx.fail("INVALID_REQUEST", "This call only reads, so there is nothing to plan.");
      const denial =
        authorizeTool(name, args, policy) ?? authorizePayload(name, action, definition.access, args, policy);
      if (denial) return denial;

      const { tenant } = policy.source ?? {};
      const context = { ...ctx.request, signal: ctx.signal };
      const call: ChangeCall = { definition, args, service, client: tool.client(), tenant, config, context };
      const request = requestDigest(call);
      const observation = await observe(call);
      if ("refused" in observation) return observation.refused;
      const { impact, note } = await observation.impact();
      const data = planData({
        tool: name,
        action,
        access,
        service,
        digest: `${request}.${observation.stateDigest}`,
        args: shownFields(args, definition),
        unknownArguments: Object.keys(sent).filter((key) => !Object.hasOwn(definition.inputSchema, key)),
        observation,
        impact,
        impactNote: note,
      });
      return ctx.ok(data.item, { structured: data });
    },
  });
}

/** Offers the tool when the configured services have something to change. */
export function registerPlanTool(
  server: McpServer,
  serviceTools: readonly ServiceTool[],
  options: { readonly policy: ToolPolicy; readonly telemetry?: ToolTelemetry; readonly config?: EnvConfig },
): boolean {
  const { policy, telemetry, config } = options;
  const changing = serviceTools.filter(({ definition }) => canChange(definition, policy));
  if (changing.length === 0) return false;
  const tools = new Map(changing.map((tool) => [tool.definition.name, tool]));
  const resolveClient = (): SapApiClient => {
    throw new Error("The plan tool resolves the client of the planned tool");
  };
  return registerTool(
    server,
    { resolveClient, policy, config, domain: "plan", telemetry },
    planTool(tools, policy, config),
  );
}
