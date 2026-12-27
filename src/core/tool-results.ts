/**
 * src/core/tool-results.ts
 *
 * The answer to a tool call in both forms (docs/adr/0016): the text block, and `structuredContent` for
 * the results that MCP_STRUCTURED_RESULTS asks for.
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import { createMcpSuccessResult, DEFAULT_MAX_RESULT_BYTES } from "./apiClient.js";
import { errorResult, type McpToolResult } from "./errors.js";
import { redactSensitive } from "./redaction.js";
import { commonShape, structuredError, structuredResult } from "./results.js";
import type { InvalidArguments } from "./schema.js";
import type { ResultOptions, ToolDefinition, ToolPolicy } from "./tools.js";
import type { ToolShape } from "./visibility.js";

/** A success in both forms: the text, and `structuredContent` where the policy asks for it. */
export function success(
  definition: ToolDefinition<ToolShape>,
  args: Readonly<Record<string, unknown>>,
  policy: ToolPolicy,
  data: unknown,
  { hasMore, totalCount, structured, added }: ResultOptions,
): McpToolResult {
  const {
    structuredResults: mode = "declared",
    source = {},
    maxResultBytes: maxBytes = DEFAULT_MAX_RESULT_BYTES,
  } = policy;
  const options = { enabled: policy.redactSecrets, extraKeys: definition.redactKeys };
  const shown = redactSensitive(data, options);
  // What the server adds is short. An answer that is too long gives way to it.
  const second = added ? createMcpSuccessResult(redactSensitive(added, options)).content : [];
  const room = second.reduce((left, { text }) => left - Buffer.byteLength(text), maxBytes);
  const result = createMcpSuccessResult(shown, hasMore, undefined, Math.max(room, 0));
  result.content.push(...second);
  const declared = structured && redactSensitive(structured, options);
  if (mode === "off" || !(declared || mode === "all")) return result;
  // SAP's cursor doesn't fit a list that this server cut, so the next page is always given as `skip`.
  const skip = "skip" in definition.inputSchema && !args["skiptoken"] ? Number(args["skip"] ?? 0) : undefined;
  return {
    ...result,
    structuredContent: structuredResult(declared ?? commonShape(shown, { hasMore, total: totalCount, skip }), {
      source,
      maxBytes,
      declared: declared !== undefined,
      skip,
    }),
  };
}

/** An error names the deployment and says whether the call can be sent again; other results stay as they are. */
export function withStructuredError(
  result: CallToolResult,
  policy: ToolPolicy,
  mayHaveChanged: boolean,
): CallToolResult {
  if (!result.isError || !result.structuredContent) return result;
  if (policy.structuredResults === "off") return { ...result, structuredContent: undefined };
  return {
    ...result,
    structuredContent: structuredError(result as McpToolResult, policy.source ?? {}, mayHaveChanged),
  };
}

/** The text is the one the SDK gives, without a code, as it has been since 3.0. */
export function invalidArguments(tool: string, { problems }: InvalidArguments, policy: ToolPolicy): CallToolResult {
  const text = `Input validation error: Invalid arguments for tool ${tool}: ${problems}`;
  const error = errorResult("INVALID_REQUEST", text, { quoted: true });
  return withStructuredError({ ...error, content: [{ type: "text", text }] }, policy, false);
}
