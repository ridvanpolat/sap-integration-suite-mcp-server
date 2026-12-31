/**
 * src/core/tool-results.ts
 *
 * The answer to a tool call in both forms (docs/adr/0016): the text block, and `structuredContent` for
 * the results that MCP_STRUCTURED_RESULTS asks for.
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import { returnsPayload } from "./access.js";
import { createMcpSuccessResult, DEFAULT_MAX_RESULT_BYTES } from "./apiClient.js";
import { errorResult, type McpToolResult } from "./errors.js";
import { redactSensitive } from "./redaction.js";
import { commonShape, structuredBytes, structuredError, structuredResult, type StructuredData } from "./results.js";
import type { InvalidArguments } from "./schema.js";
import type { ResultOptions, ToolDefinition, ToolPolicy } from "./tools.js";
import type { ToolShape } from "./visibility.js";

type Arguments = Readonly<Record<string, unknown>>;

const redactionOf = (definition: ToolDefinition<ToolShape>, args: Arguments, policy: ToolPolicy) => ({
  enabled: policy.redactSecrets,
  extraKeys: definition.redactKeys,
  namesInOtherFields: !definition.masksValues,
  isBody: returnsPayload(definition.access, args),
});

/** A page of a list that goes on with a cursor, in both forms. */
export interface CursorPage {
  readonly data: unknown;
  readonly structured: StructuredData & { readonly items: readonly object[] };
}

/**
 * The longest page that a result has room for. What a page says about itself goes by its last entry, so nothing can be
 * cut from it afterwards: `build` makes another one, with at most so many entries. Only the texts of a single entry
 * that is too long are shortened, as in any other result.
 */
export function longestPage(
  definition: ToolDefinition<ToolShape>,
  args: Arguments,
  policy: ToolPolicy,
  build: (most: number) => CursorPage,
): CursorPage {
  const { structuredResults: mode, source = {}, maxResultBytes: maxBytes = DEFAULT_MAX_RESULT_BYTES } = policy;
  const options = redactionOf(definition, args, policy);
  const bytesOf = ({ data, structured }: CursorPage) =>
    Math.max(
      Buffer.byteLength(JSON.stringify(redactSensitive(data, options), null, 2), "utf8"),
      mode === "off" ? 0 : structuredBytes(redactSensitive(structured, options), { source, maxBytes, declared: true }),
    );
  for (let most = Number.POSITIVE_INFINITY; ;) {
    const page = build(most);
    const { length } = page.structured.items;
    // Pages that don't get shorter would keep the server busy for ever.
    if (length > most) throw new Error(`A page with ${length} entries was made, and there is room for ${most}`);
    const bytes = length > 1 ? bytesOf(page) : 0;
    if (bytes <= maxBytes) return page;
    // Entries are about equally long, so a few steps are enough.
    most = Math.max(1, Math.min(length - 1, Math.floor((length * maxBytes) / bytes)));
  }
}

/** A success in both forms: the text, and `structuredContent` where the policy asks for it. */
export function success(
  definition: ToolDefinition<ToolShape>,
  args: Arguments,
  policy: ToolPolicy,
  data: unknown,
  { hasMore, totalCount, url, structured, added }: ResultOptions,
): McpToolResult {
  const {
    structuredResults: mode = "declared",
    source = {},
    maxResultBytes: maxBytes = DEFAULT_MAX_RESULT_BYTES,
  } = policy;
  const options = redactionOf(definition, args, policy);
  const shown = redactSensitive(data, { ...options, address: url });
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
export function withStructuredError(result: CallToolResult, policy: ToolPolicy, once: boolean): CallToolResult {
  if (!result.isError || !result.structuredContent) return result;
  if (policy.structuredResults === "off") return { ...result, structuredContent: undefined };
  return {
    ...result,
    structuredContent: structuredError(result as McpToolResult, policy.source ?? {}, once),
  };
}

/** The text is the one the SDK gives, without a code, as it has been since 3.0. */
export function invalidArguments(tool: string, { problems }: InvalidArguments, policy: ToolPolicy): CallToolResult {
  const text = `Input validation error: Invalid arguments for tool ${tool}: ${problems}`;
  const error = errorResult("INVALID_REQUEST", text, { quoted: true });
  return withStructuredError({ ...error, content: [{ type: "text", text }] }, policy, false);
}
