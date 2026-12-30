/**
 * src/core/agent-audit/settings.ts
 *
 * The settings that matter for security, as the records of a start and a stop show them (docs/adr/0017,
 * section 8). No value here is a secret.
 */

import { domainConfig, getActiveDomains, type EnvConfig } from "../../config/env.js";
import { manifestEntry } from "../domains.js";

export interface Inbound {
  /** Who issues the callers' tokens. Without one nobody signs in. */
  readonly issuer?: string | undefined;
}

/** The client ID with which a service is called now. Open Connectors has none. */
export type ClientIdOf = (service: string) => string | undefined;

export function auditSettings(config: EnvConfig, clientIdOf: ClientIdOf, { issuer }: Inbound) {
  const { allowedTools } = config;
  return {
    /** The only one since 4.0.0. Records of earlier versions can say "stdio". */
    transport: "streamable-http",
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
    content_reads: config.content.reads,
    content_writes: config.content.writes,
    /** Only where content can be changed. */
    write_packages: config.content.writes ? config.content.packages : undefined,
    redact_secrets: config.redactSecrets,
    export_tool: config.exportTool.enabled,
    message_list: config.messageList,
    approval: config.approval.mode,
    approval_issuer: config.approval.mode === "grant" ? config.approval.issuer : undefined,
    services: getActiveDomains(config).map((service) => ({
      service,
      host: new URL(domainConfig(config, manifestEntry(service)).url ?? "").host,
      client_id: clientIdOf(service),
    })),
  };
}

export type AuditSettings = ReturnType<typeof auditSettings>;
