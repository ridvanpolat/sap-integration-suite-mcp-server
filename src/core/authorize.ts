/**
 * src/core/authorize.ts
 *
 * Decides whether a classified tool call may proceed: the deployment's list of tools
 * (MCP_ALLOWED_TOOLS), the read-only profile, the caller's scopes and payload access
 * (docs/adr/0002, 0003 and 0013), and for a change that it doesn't save a mask in place of a
 * secret (docs/adr/0008). Each check returns the error result of a refused call.
 */

import { isAllowed, returnsPayload, scopeSatisfied, type AccessLevel, type AccessSpec } from "./access.js";
import { errorResult, type McpToolResult } from "./errors.js";
import { markedArguments, REDACTED } from "./redaction.js";
import type { ToolPolicy } from "./tools.js";

const subjectOf = (tool: string, action: string | undefined) =>
  action ? `"${tool}" (action "${action}")` : `"${tool}"`;

/** Rejects a call to a tool or an action that is not in the deployment's list (MCP_ALLOWED_TOOLS). */
export function authorizeTool(
  tool: string,
  args: Readonly<Record<string, unknown>>,
  policy: ToolPolicy,
): McpToolResult | undefined {
  const action = args["action"];
  if (isAllowed(policy.allowedTools, tool, action)) return undefined;
  return errorResult(
    "FORBIDDEN_BY_PROFILE",
    `${subjectOf(tool, typeof action === "string" ? action : undefined)} is not among the tools of this deployment (MCP_ALLOWED_TOOLS).`,
  );
}

/**
 * Checks the read-only profile and the caller's scopes for a classified call.
 * Returns an error result when the call must not proceed.
 */
export function authorizeCall(
  tool: string,
  level: AccessLevel,
  action: string | undefined,
  policy: ToolPolicy,
  grantedScopes: readonly string[] | undefined,
): McpToolResult | undefined {
  const subject = subjectOf(tool, action);
  if (policy.profile === "read-only" && level !== "read") {
    return errorResult(
      "FORBIDDEN_BY_PROFILE",
      `${subject} is a ${level} operation; this server runs with MCP_TOOL_PROFILE=read-only.`,
    );
  }
  if (policy.enforceScopes && !scopeSatisfied(level, grantedScopes ?? [], policy.scopes)) {
    return errorResult(
      "INSUFFICIENT_SCOPE",
      `${subject} is a ${level} operation and requires the scope "${policy.scopes[level]}".`,
    );
  }
  return undefined;
}

/** Rejects a call that returns business payloads while payload access is off. */
export function authorizePayload(
  tool: string,
  action: string | undefined,
  spec: AccessSpec,
  args: Readonly<Record<string, unknown>>,
  policy: ToolPolicy,
): McpToolResult | undefined {
  if (policy.payloadAccess || !returnsPayload(spec, args)) return undefined;
  const subject = subjectOf(tool, action);
  return errorResult(
    "PAYLOAD_ACCESS_DISABLED",
    `${subject} returns message or stored payloads; payload access is off on this server (MCP_ALLOW_PAYLOAD_ACCESS=true turns it on).`,
  );
}

/**
 * Rejects a change that has `[REDACTED]` as a value. Whoever sends it has it from a result or a plan of this server, and
 * a plan masks secrets whatever MCP_REDACT_SECRETS says.
 */
export function refuseMask(args: Readonly<Record<string, unknown>>): McpToolResult | undefined {
  const names = markedArguments(args);
  if (names.length === 0) return undefined;
  return errorResult(
    "INVALID_REQUEST",
    `${names.join(", ")}: "${REDACTED}" stands for a secret that this server has masked. SAP would save these characters in place of the secret, so nothing was sent. Pass the real value, or leave it out if the change works without it.`,
  );
}
