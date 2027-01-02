/**
 * src/core/authorize.ts
 *
 * Decides whether a classified tool call may proceed: the deployment's list of tools
 * (MCP_ALLOWED_TOOLS), the read-only profile, the caller's scopes and payload access
 * (docs/adr/0002, 0003 and 0013), and for a change that it doesn't save a mask in place of a
 * secret (docs/adr/0008). Each check returns the error result of a refused call.
 */

import {
  classifyAccess,
  expandsToProperties,
  isAllowed,
  namesExchangeProperties,
  returnsPayload,
  scopeSatisfied,
  type AccessLevel,
  type AccessSpec,
} from "./access.js";
import { errorResult, type McpToolResult } from "./errors.js";
import { markedArguments, NOT_SHOWN, REDACTED } from "./redaction.js";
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

/** The tools of the services that trace messages. `sap_export_get` looks at the address and its query by itself. */
const TRACING = /^sap_(?:cpi|eic)_/;

/** The texts in an argument, also those in a filter that is an object. */
const textsIn = (value: unknown): string[] => {
  if (typeof value === "string") return [value];
  return typeof value === "object" && value !== null ? Object.values(value).flatMap(textsIn) : [];
};

/**
 * True if the query of a call leads to exchange properties. What a change saves is no query: a script can have such an
 * address in it. Nor is `contains`, which this server looks for by itself in what SAP returns.
 */
function followsLink(
  tool: string,
  spec: AccessSpec,
  { expand, contains: _contains, ...others }: Readonly<Record<string, unknown>>,
): boolean {
  if (!TRACING.test(tool)) return false;
  if (typeof expand === "string" && namesExchangeProperties(expand)) return true;
  return classifyAccess(spec, others) === "read" && textsIn(others).some(expandsToProperties);
}

/** Rejects a call that returns business payloads while payload access is off. */
export function authorizePayload(
  tool: string,
  action: string | undefined,
  spec: AccessSpec,
  args: Readonly<Record<string, unknown>>,
  policy: ToolPolicy,
): McpToolResult | undefined {
  if (policy.payloadAccess) return undefined;
  const isLink = followsLink(tool, spec, args);
  if (!isLink && !returnsPayload(spec, args)) return undefined;
  const what = isLink
    ? "returns with this 'expand' the exchange properties of traced messages, which can hold their bodies"
    : "returns message or stored payloads";
  return errorResult(
    "PAYLOAD_ACCESS_DISABLED",
    `${subjectOf(tool, action)} ${what}; payload access is off on this server (MCP_ALLOW_PAYLOAD_ACCESS=true turns it on).`,
  );
}

const MARKS = [
  [REDACTED, "a secret that this server has masked. SAP would save these characters in place of the secret"],
  [NOT_SHOWN, "data that this server shows with payload access only. SAP would take these characters for the data"],
] as const;

/**
 * Rejects a change that has a mark of this server as a value. Whoever sends it has it from a result or a plan, and a plan
 * masks secrets whatever MCP_REDACT_SECRETS says.
 */
export function refuseMask(args: Readonly<Record<string, unknown>>): McpToolResult | undefined {
  for (const [mark, meaning] of MARKS) {
    const names = markedArguments(args, mark);
    if (names.length === 0) continue;
    return errorResult(
      "INVALID_REQUEST",
      `${names.join(", ")}: "${mark}" stands for ${meaning}, so nothing was sent. Pass the real value, or leave it out if the change works without it.`,
    );
  }
  return undefined;
}
