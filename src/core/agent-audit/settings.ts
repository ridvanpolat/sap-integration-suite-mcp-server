/**
 * src/core/agent-audit/settings.ts
 *
 * The settings that matter for security, as the records of a start and a stop show them (docs/adr/0017,
 * section 8). No value here is a secret.
 */

import { domainConfig, getActiveDomains, type EnvConfig } from "../../config/env.js";
import { manifestEntry } from "../domains.js";

export interface Inbound {
  readonly transport: "stdio" | "streamable-http";
  /** Who issues the callers' tokens. Without one nobody signs in. */
  readonly issuer?: string;
}

/** Client IDs of the configured service keys. Open Connectors has none. */
export function serviceClientIds(config: EnvConfig): Map<string, string> {
  return new Map(
    getActiveDomains(config).flatMap((key) => {
      const service = domainConfig(config, manifestEntry(key));
      return "clientId" in service && service.clientId ? [[key, service.clientId] as const] : [];
    }),
  );
}

export function auditSettings(config: EnvConfig, { transport, issuer }: Inbound) {
  const clientIds = serviceClientIds(config);
  const { allowedTools } = config;
  return {
    transport,
    authentication: issuer ? "bearer" : "none",
    issuer,
    tool_profile: config.toolProfile,
    /** As in MCP_ALLOWED_TOOLS; without a list all tools are allowed. */
    allowed_tools:
      allowedTools &&
      [...allowedTools].flatMap(([tool, actions]) =>
        actions === "all" ? [tool] : [...actions].map((action) => `${tool}:${action}`),
      ),
    tool_visibility: config.toolVisibility,
    payload_access: config.payloadAccess,
    redact_secrets: config.redactSecrets,
    export_tool: config.exportTool.enabled,
    services: getActiveDomains(config).map((service) => ({
      service,
      host: new URL(domainConfig(config, manifestEntry(service)).url ?? "").host,
      client_id: clientIds.get(service),
    })),
  };
}

export type AuditSettings = ReturnType<typeof auditSettings>;
