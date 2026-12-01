/**
 * src/core/registry.ts
 *
 * Registers the configured domains on a per-session MCP server. Domain modules
 * are located through the manifest's `module` folder and loaded lazily, so an
 * unconfigured domain is never imported. A domain that fails to load or
 * register is logged and skipped; the other domains keep working.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { DomainEntry } from "./domains.js";
import type { DomainContext, SAPDomainModule } from "./domain.js";
import type { ToolPolicy } from "./tools.js";
import type { Runtime } from "../runtime.js";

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
async function loadDomainModule(entry: DomainEntry): Promise<SAPDomainModule> {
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
        telemetry: {
          logger: runtime.logger,
          metrics: runtime.instruments,
          audit: runtime.audit,
          lifecycle: runtime.lifecycle,
        },
      };
      mod.registerTools(server, ctx);
      mod.registerResources(server, ctx);
      mod.registerPrompts(server);
      domain.registrationFailed = false;
      registered.push(mod.name);
      log("info", `Registered domain: ${mod.name}`);
    } catch (err: unknown) {
      domain.registrationFailed = true;
      const message = err instanceof Error ? err.message : String(err);
      log("error", `Failed to register domain "${domain.entry.key}": ${message}`);
    }
  }
  return registered;
}
