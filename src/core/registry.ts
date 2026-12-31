/**
 * src/core/registry.ts
 *
 * Registers the configured domains on a per-session MCP server. Domain modules
 * are located through the manifest's `module` folder and loaded lazily, so an
 * unconfigured domain is never imported. A domain that fails to load or
 * register is logged and skipped; the other domains keep working.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import type { DomainEntry } from "./domains.js";
import { canChange, type ServiceTool } from "./change-plan/plan-tool.js";
import type { DomainContext, SAPDomainModule } from "./domain.js";
import { namedButOff, type ToolPolicy } from "./tools.js";
import { toolTelemetry, type DomainRuntime, type Runtime } from "../runtime.js";

export type { SAPDomainModule } from "./domain.js";

export type RegistryLogger = (level: "debug" | "info" | "warn" | "error", message: string) => void;

function isDomainModule(value: unknown): value is SAPDomainModule {
  const v = value as Partial<SAPDomainModule> | undefined;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof v.registerTools === "function" &&
    typeof v.registerResources === "function"
  );
}

/** Loads the module named by the manifest entry (src/domains/<module>/index). */
export async function loadDomainModule(entry: DomainEntry): Promise<SAPDomainModule> {
  // Runtime specifier: resolved by Node (dist/*.js), tsx and Vitest alike.
  const specifier = new URL(`../domains/${entry.module}/index.js`, import.meta.url).href;
  const mod: unknown = await import(specifier);
  const candidate = (mod as { default?: unknown }).default;
  if (!isDomainModule(candidate) || candidate.domainKey !== entry.key) {
    throw new Error(`src/domains/${entry.module} does not export the "${entry.key}" domain module`);
  }
  return candidate;
}

/**
 * Registers tools, resources and prompts of every configured domain.
 * @returns the display names of the registered domains.
 */
export async function registerActiveDomains(
  server: McpServer,
  runtime: Runtime,
  policy: ToolPolicy,
  log: RegistryLogger,
): Promise<string[]> {
  const registered: string[] = [];
  for (const domain of runtime.domains) {
    try {
      const mod = await loadDomainModule(domain.entry);
      const ctx: DomainContext = {
        client: domain.client,
        config: runtime.config,
        policy,
        telemetry: toolTelemetry(runtime),
      };
      mod.registerTools(server, ctx);
      mod.registerResources(server, ctx);
      mod.registerPrompts(server);
      domain.registrationFailed = false;
      registered.push(mod.name);
      log("info", `Registered domain: ${mod.name}`);
      for (const { name, reason } of namedButOff(mod.tools, runtime.config)) log("info", `${name}: ${reason}`);
    } catch (err: unknown) {
      domain.registrationFailed = true;
      const message = err instanceof Error ? err.message : String(err);
      log("error", `Failed to register domain "${domain.entry.key}": ${message}`);
    }
  }
  return registered;
}

/** Found once for each service: a server is built for every session, or even every request. */
const changingTools = new WeakMap<DomainRuntime, readonly ServiceTool[]>();

/** The tools of the registered services that this deployment could make a change with. */
export async function toolsToPlan({ domains, config }: Runtime): Promise<ServiceTool[]> {
  const working = domains.filter(({ registrationFailed }) => !registrationFailed);
  const tools = await Promise.all(
    working.map(async (domain) => {
      const known = changingTools.get(domain);
      if (known) return known;
      const { entry, client } = domain;
      const changing = (await loadDomainModule(entry)).tools
        .filter((definition) => canChange(definition, config))
        .map((definition) => ({ definition, service: entry.key, client: () => client }));
      changingTools.set(domain, changing);
      return changing;
    }),
  );
  return tools.flat();
}
