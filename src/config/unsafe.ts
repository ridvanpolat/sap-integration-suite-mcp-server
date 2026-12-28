/**
 * src/config/unsafe.ts
 *
 * Settings that reduce protection, one sentence each, for `--check`. The sentences name settings and
 * never their configured values. The production checklist in docs/operations.md explains them.
 */

import { changesAtRuntime, changesContent } from "./content.js";
import type { EnvConfig } from "./env.js";
import type { HttpConfig } from "./http.js";
import { isLoopbackHostname } from "./shared.js";

type Rule = readonly [applies: boolean, sentence: string];

const sentences = (rules: readonly Rule[]) => rules.filter(([applies]) => applies).map(([, sentence]) => sentence);

export function unsafeSettings(config: EnvConfig, env: Record<string, string | undefined>): string[] {
  return sentences([
    [
      env["NODE_TLS_REJECT_UNAUTHORIZED"] === "0",
      "NODE_TLS_REJECT_UNAUTHORIZED=0: certificates are not checked, so anyone on the way can read and change what goes to SAP, client secrets included.",
    ],
    [!config.redactSecrets, "MCP_REDACT_SECRETS=false: tool results show credentials and Key-Value Map values."],
    [
      config.payloadAccess,
      "MCP_ALLOW_PAYLOAD_ACCESS=true: message bodies and stored content can enter the model's context.",
    ],
    [
      config.content.reads,
      "MCP_ALLOW_CONTENT_READS=true: scripts, mappings and schemas can enter the model's context. Secrets in them are masked in the usual forms, not in all.",
    ],
    [
      changesContent(config),
      "MCP_ALLOW_CONTENT_WRITES=true: callers can write scripts into the packages of MCP_WRITE_PACKAGES. Once one is deployed, it runs in the tenant and sees every message of its flow.",
    ],
    ...changesAtRuntime(config).map((tool): Rule => [
      true,
      `${tool} is offered next to MCP_ALLOW_CONTENT_WRITES=true, and MCP_APPROVAL is off: together they can change what runs without a deployment and without a person. Leave it out with MCP_ALLOWED_TOOLS.`,
    ]),
    [
      config.exportTool.enabled,
      "MCP_ENABLE_EXPORT_TOOL=true: callers can read in bulk, which SAP's API Policy restricts (docs/sap-api-policy.md, section 4).",
    ],
    [
      config.messageList,
      "MCP_ENABLE_MESSAGE_LIST=true: callers can read the headers of all messages, and SAP's API Policy restricts reading in bulk (docs/sap-api-policy.md, section 4).",
    ],
    [
      config.resilience.rateLimitPerMinute === 0,
      "SAP_RATE_LIMIT_PER_MINUTE=0: nothing keeps requests within SAP's limits (docs/sap-api-policy.md, section 2).",
    ],
    [
      config.approval.mode === "grant" && config.auditOutput === undefined,
      "MCP_APPROVAL=grant without MCP_AUDIT_OUTPUT: only the log on stderr names who approved a change.",
    ],
    [
      config.metrics.port !== undefined && !isLoopbackHostname(config.metrics.host),
      "MCP_METRICS_HOST is not a loopback address: metrics and status ask for no authentication, so keep that port on a private network.",
    ],
  ]);
}

export function unsafeHttpSettings(http: HttpConfig): string[] {
  return sentences([
    [
      !http.auth,
      "MCP_ALLOW_UNAUTHENTICATED=true: every client that can reach the port can call every tool with the server's SAP identity.",
    ],
    [
      !isLoopbackHostname(http.host) && http.allowedHosts.length === 0,
      "MCP_ALLOWED_HOSTS is not set and HOST is not a loopback address: the Host header is not checked.",
    ],
    [
      http.trustProxy === true,
      "MCP_TRUST_PROXY=true: clients can choose the address that rate limits and session quotas count. Set the number of proxies or their addresses.",
    ],
  ]);
}
