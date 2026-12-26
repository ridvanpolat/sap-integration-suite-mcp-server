/**
 * src/core/domain.ts
 *
 * Contract between the registry and the domain modules. A domain module is
 * pure data — tool, resource and prompt definitions — and receives its
 * dependencies through a DomainContext at registration time. There is no
 * module-level client or configuration state.
 */

import type { GetPromptResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { EnvConfig } from "../config/env.js";
import { isAllowed, type AllowedTools } from "./access.js";
import { manifestEntry, type DomainKey } from "./domains.js";
import type { SapApiClient, SapClient } from "./apiClient.js";
import type { SapPermission } from "./permissions.js";
import { toErrorResult, errorCodeOf } from "./errors.js";
import { redactSensitive } from "./redaction.js";
import { addResourceToCatalogue } from "./refused-calls.js";
import { withResourceSpan } from "./tracing.js";
import { identifyCall, requestOf, resourceRequestContext } from "./caller.js";
import {
  DEFAULT_TOOL_POLICY,
  registerTool,
  type ToolDefinition,
  type ToolPolicy,
  type ToolTelemetry,
} from "./tools.js";

/** Dependencies handed to a domain at registration time. */
export interface DomainContext {
  /** Process-level client of the domain (shared by all sessions of one tenant). */
  readonly client: SapApiClient;
  readonly config: EnvConfig;
  readonly policy: ToolPolicy;
  /** Logs, metrics, audit and lifecycle sinks of the tool pipeline. */
  readonly telemetry?: ToolTelemetry;
}

export interface ResourceDefinition {
  readonly name: string;
  readonly uri: string;
  /** Used in the error text: "Error loading <label>: ...". */
  readonly label: string;
  /**
   * The tool calls that return the same rows, as `<tool>` or `<tool>:<action>`. A deployment with a
   * list of tools (MCP_ALLOWED_TOOLS) offers the resource only when it has one of them.
   */
  readonly sameAs: readonly string[];
  load(client: SapClient): Promise<unknown>;
}

type PromptArgument = z.ZodType<string, string>;
type PromptArgs = Record<string, PromptArgument | z.ZodOptional<PromptArgument>>;

export interface PromptDefinition<S extends PromptArgs = PromptArgs> {
  readonly name: string;
  readonly description: string;
  readonly argsSchema?: S;
  render(args: z.infer<z.ZodObject<S>>): GetPromptResult;
}

export interface SAPDomainModule {
  readonly name: string;
  readonly domainKey: DomainKey;
  readonly tools: readonly ToolDefinition[];
  /** What SAP asks for before it answers these tools. */
  readonly permissions: readonly SapPermission[];
  readonly resources: readonly ResourceDefinition[];
  readonly prompts: readonly PromptDefinition[];
  registerTools(server: McpServer, ctx: DomainContext): void;
  registerResources(server: McpServer, ctx: DomainContext): void;
  registerPrompts(server: McpServer): void;
}

/** Keeps the argument types of a prompt definition. */
export function definePrompt<S extends PromptArgs>(definition: PromptDefinition<S>): PromptDefinition<S> {
  return definition;
}

function isResourceAllowed({ sameAs }: ResourceDefinition, tools: AllowedTools | undefined): boolean {
  return sameAs.some((call) => {
    const [name = "", action] = call.split(":");
    return isAllowed(tools, name, action);
  });
}

/** Builds the registration functions of a domain from its definitions. */
export function defineDomain(definition: {
  domainKey: DomainKey;
  tools: readonly ToolDefinition[];
  permissions: readonly SapPermission[];
  resources: readonly ResourceDefinition[];
  prompts: readonly PromptDefinition[];
}): SAPDomainModule {
  return {
    ...definition,
    // The display name comes from the manifest, the single list of domains.
    name: manifestEntry(definition.domainKey).displayName,
    registerTools(server, ctx) {
      const deps = {
        resolveClient: () => ctx.client,
        policy: ctx.policy,
        config: ctx.config,
        domain: definition.domainKey,
        telemetry: ctx.telemetry,
      };
      for (const tool of definition.tools) registerTool(server, deps, tool);
    },
    registerResources(server, ctx) {
      const policy = ctx.policy ?? DEFAULT_TOOL_POLICY;
      for (const resource of definition.resources) {
        const offered = isResourceAllowed(resource, policy.allowedTools);
        const entry = { uri: resource.uri, service: definition.domainKey, offered };
        addResourceToCatalogue(server, entry);
        if (!offered) continue;
        server.registerResource(resource.name, resource.uri, {}, (uri, handlerContext) => {
          const caller = requestOf(handlerContext);
          return withResourceSpan(resource.uri, { "sap.domain": definition.domainKey }, caller?._meta, async (span) => {
            const call = identifyCall(span, caller, policy.sessionId);
            const request = resourceRequestContext(call, caller?.signal, resource.uri);
            const audited = ctx.telemetry?.agentAudit?.resourceRead({
              resource: entry,
              auth: caller?.authInfo,
              ids: call.fields,
            });
            try {
              const data = await resource.load(ctx.client.withContext(request));
              const text = JSON.stringify(redactSensitive(data, { enabled: policy.redactSecrets }), null, 2);
              audited?.found(data);
              await audited?.end({ failed: false, requests: request.requests });
              return { contents: [{ uri: uri.href, mimeType: "application/json", text }] };
            } catch (err) {
              const errorCode = errorCodeOf(toErrorResult(err));
              await audited?.end({ failed: true, errorCode, requests: request.requests });
              const message = err instanceof Error ? err.message : String(err);
              return {
                contents: [
                  { uri: uri.href, mimeType: "text/plain", text: `Error loading ${resource.label}: ${message}` },
                ],
              };
            }
          });
        });
      }
    },
    registerPrompts(server) {
      for (const prompt of definition.prompts) {
        const config = { description: prompt.description };
        const render = (args: unknown) => prompt.render(args as never);
        if (prompt.argsSchema) {
          server.registerPrompt(prompt.name, { ...config, argsSchema: z.object(prompt.argsSchema) }, render);
        } else server.registerPrompt(prompt.name, config, render);
      }
    },
  };
}

/** Context for tests and embedders: defaults for configuration and policy. */
export function createDomainContext(parts: {
  client: SapApiClient;
  config: EnvConfig;
  policy?: ToolPolicy;
}): DomainContext {
  return { client: parts.client, config: parts.config, policy: parts.policy ?? DEFAULT_TOOL_POLICY };
}
