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
import { DEFAULT_MAX_RESULT_BYTES } from "../apiClient.js";
import { authorizePayload, authorizeTool } from "../authorize.js";
import type { SapApiClient } from "../http/client.js";
import { describeProblems } from "../schema.js";
import { defineTool, registerTool, type ToolDefinition, type ToolPolicy, type ToolTelemetry } from "../tools.js";
import { restrictTool } from "../visibility.js";
import { observe, requestDigest, shownCall, type ChangeCall } from "./plan.js";
import { planData, planOutput } from "./plan-output.js";
import { PLAN_TOOL_NAME } from "./state.js";

/** A tool of a configured service. */
export interface ServiceTool {
  readonly definition: ToolDefinition;
  readonly service: string;
  readonly client: () => SapApiClient;
}

/** For the deployment and the page around a plan. */
const RESERVED_BYTES = 1_000;
const CUT =
  "This change can't be planned here: what it does to the file doesn't fit in a result (MCP_MAX_RESULT_BYTES), and whoever approves it would see only a part.";

/** Whether a deployment with this list of tools and payload access could make a change with the tool. */
export function canChange(
  definition: ToolDefinition,
  {
    payloadAccess: payload,
    allowedTools: tools,
    content,
  }: Pick<ToolPolicy, "payloadAccess" | "allowedTools" | "content">,
) {
  const limits: AccessLimits = { maxLevel: "destructive", payload, tools, content };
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
        const text = `The arguments don't fit ${name}: ${describeProblems(parsed.error.issues)}`;
        return ctx.fail("INVALID_REQUEST", text, { quoted: true });
      }
      const args = parsed.data as Readonly<Record<string, unknown>>;
      const access = classifyAccess(definition.access, args);
      const action = describeAction(definition.access, args);
      if (access === "read") return ctx.fail("INVALID_REQUEST", "This call only reads, so there is nothing to plan.");
      const denial =
        authorizeTool(name, args, policy) ?? authorizePayload(name, action, definition.access, args, policy);
      if (denial) return denial;

      const { source } = policy;
      const context = { ...ctx.request, signal: ctx.signal };
      const call: ChangeCall = { definition, args, sent, service, client: tool.client(), source, config, context };
      const request = requestDigest(call);
      const observation = await observe(call);
      if ("refused" in observation) return observation.refused;
      const forPeople = await observation.forPeople();
      const data = planData({
        tool: name,
        action,
        access,
        service,
        digest: `${request}.${observation.stateDigest}`,
        shown: shownCall(call, observation),
        unknownArguments: Object.keys(sent).filter((key) => !Object.hasOwn(definition.inputSchema, key)),
        observation,
        forPeople,
      });
      const { maxResultBytes = DEFAULT_MAX_RESULT_BYTES } = policy;
      const isCut = Buffer.byteLength(JSON.stringify(data.item, null, 2)) + RESERVED_BYTES > maxResultBytes;
      if (isCut && data.item.untrusted.difference !== undefined) return ctx.fail("INVALID_REQUEST", CUT);
      return ctx.ok(data.item, { structured: data });
    },
  });
}

/** Offers the tool when the deployment has something to change: `changing` are the tools that can. */
export function registerPlanTool(
  server: McpServer,
  changing: readonly ServiceTool[],
  options: { readonly policy: ToolPolicy; readonly telemetry?: ToolTelemetry; readonly config?: EnvConfig },
): boolean {
  const { policy, telemetry, config } = options;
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
