/**
 * src/core/errors.ts
 *
 * The one error-handling path (docs/adr/0007-error-model.md). Every tool error
 * result starts with a stable `[CODE]`, followed by a message that preserves
 * SAP's own error text where present but never echoes credentials, query
 * values or raw HTML. The same error in `structuredContent` (docs/adr/0016)
 * says whether the failure can pass, and keeps words of others apart.
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import { ODataInputError } from "./odata.js";
import { redactSensitive, redactUrl, truncateText } from "./redaction.js";

export const ERROR_CODES = [
  "INVALID_REQUEST",
  "DOMAIN_NOT_CONFIGURED",
  "FORBIDDEN_BY_PROFILE",
  "INSUFFICIENT_SCOPE",
  "PAYLOAD_ACCESS_DISABLED",
  "PAYLOAD_TOO_LARGE",
  "NOT_AVAILABLE",
  "UPSTREAM_BAD_REQUEST",
  "UPSTREAM_UNAUTHORIZED",
  "UPSTREAM_FORBIDDEN",
  "UPSTREAM_NOT_FOUND",
  "UPSTREAM_CONFLICT",
  "UPSTREAM_RATE_LIMITED",
  "UPSTREAM_UNAVAILABLE",
  "UPSTREAM_ERROR",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_NETWORK_ERROR",
  "UPSTREAM_INVALID_RESPONSE",
  "UPSTREAM_URL_REJECTED",
  "CONCURRENCY_LIMIT",
  "RATE_LIMITED",
  "AUDIT_UNAVAILABLE",
  "APPROVAL_REQUIRED",
  "APPROVAL_INVALID",
  "APPROVAL_DECLINED",
  "PLAN_STALE",
  "CONTENT_CHANGED",
  "CANCELLED",
  "INTERNAL_ERROR",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** MCP tool result with a text block and an optional structured form (compatible with the SDK's CallToolResult). */
export interface McpToolResult {
  [x: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: object;
  isError?: boolean;
}

export function errorCodeForStatus(status: number): ErrorCode {
  if (status === 400) return "UPSTREAM_BAD_REQUEST";
  if (status === 401) return "UPSTREAM_UNAUTHORIZED";
  if (status === 403) return "UPSTREAM_FORBIDDEN";
  if (status === 404) return "UPSTREAM_NOT_FOUND";
  if (status === 409 || status === 412) return "UPSTREAM_CONFLICT";
  if (status === 413) return "PAYLOAD_TOO_LARGE";
  if (status === 429) return "UPSTREAM_RATE_LIMITED";
  if (status === 502 || status === 503 || status === 504) return "UPSTREAM_UNAVAILABLE";
  return "UPSTREAM_ERROR";
}

export class SapApiError extends Error {
  public readonly status: number;
  public readonly statusText: string;
  public readonly url: string;
  public readonly method: string;
  public readonly responseBody?: unknown;
  public readonly isHtmlError: boolean;
  public readonly code: ErrorCode;
  /** Server-requested delay before a retry (from Retry-After), in milliseconds. */
  public readonly retryAfterMs?: number;

  constructor(params: {
    message: string;
    status: number;
    statusText: string;
    url: string;
    method: string;
    responseBody?: unknown;
    isHtmlError?: boolean;
    code?: ErrorCode;
    retryAfterMs?: number;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = "SapApiError";
    this.status = params.status;
    this.statusText = params.statusText;
    // A user name and a password have no place in an address, and none in an error.
    this.url = params.url.replace(/^(https?:\/\/)[^/?#]*@/i, "$1");
    this.method = params.method;
    this.responseBody = params.responseBody;
    this.isHtmlError = Boolean(params.isHtmlError);
    this.code = params.code ?? errorCodeForStatus(params.status);
    this.retryAfterMs = params.retryAfterMs;
  }
}

/** Raised for caller input that is rejected before any upstream request. */
export class ToolInputError extends Error {
  readonly code: ErrorCode;
  /** The message repeats the input. */
  readonly quoted: boolean;
  constructor(message: string, code: ErrorCode = "INVALID_REQUEST", options: { quoted?: boolean } = {}) {
    super(message);
    this.name = "ToolInputError";
    this.code = code;
    this.quoted = options.quoted ?? false;
  }
}

/** Failures that pass without a change of the call. Whether a repetition is safe is decided per call. */
const PASSING: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "UPSTREAM_RATE_LIMITED",
  "UPSTREAM_UNAVAILABLE",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_NETWORK_ERROR",
  "CONCURRENCY_LIMIT",
  "RATE_LIMITED",
  "AUDIT_UNAVAILABLE",
]);

/** True for a failure that passes without a change of the call. */
export const canPass = (error: SapApiError | ToolInputError): boolean => PASSING.has(error.code);

/** The error in `structuredContent`; the tool pipeline adds the deployment's name. */
export interface StructuredError {
  readonly error_code: ErrorCode;
  readonly retryable: boolean;
  readonly retry_after_seconds?: number;
  /** Words of this server. */
  readonly message?: string;
  /** A message that repeats words of SAP or of the caller. */
  readonly untrusted?: { readonly message: string };
}

const MAX_MESSAGE_CHARS = 500;
const MAX_BODY_CHARS = 1_000;

export interface ErrorDetails {
  /** The message repeats words of SAP or of the caller, which can be copied from SAP as well. */
  readonly quoted?: boolean;
  /** When the failure is expected to pass. */
  readonly retryAfterMs?: number;
}

/** Builds an error result with a stable code. */
export function errorResult(code: ErrorCode, message: string, details: ErrorDetails = {}): McpToolResult {
  const { quoted, retryAfterMs } = details;
  const structuredContent: StructuredError = {
    error_code: code,
    retryable: PASSING.has(code),
    ...(PASSING.has(code) &&
      retryAfterMs !== undefined && { retry_after_seconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) }),
    ...(quoted ? { untrusted: { message } } : { message }),
  };
  return { content: [{ type: "text", text: `[${code}] ${message}` }], structuredContent, isError: true };
}

/** The error with a sentence of this server about what to do, which stands apart from the words of others. */
export function withAdvice(error: McpToolResult, advice: string): McpToolResult {
  const [{ text = "" } = {}, ...more] = error.content;
  const { message, ...rest } = (error.structuredContent ?? {}) as Partial<StructuredError>;
  return {
    ...error,
    content: [{ type: "text", text: `${text}\n${advice}` }, ...more],
    structuredContent: { ...rest, message: message ? `${message} ${advice}` : advice },
  };
}

/** The code of an error result, from its text. */
export function errorCodeOf({ content: [first] }: CallToolResult): string | undefined {
  return first?.type === "text" ? /^\[([A-Z_]+)\]/.exec(first.text)?.[1] : undefined;
}

function describeBody(body: unknown): string | undefined {
  if (body === undefined || body === null || body === "") return undefined;
  if (typeof body === "string") return truncateText(body, MAX_BODY_CHARS);
  try {
    return truncateText(JSON.stringify(redactSensitive(body)), MAX_BODY_CHARS);
  } catch {
    return undefined;
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "CancellationError");
}

/** Maps any thrown value to a tool error result. */
export function toErrorResult(error: unknown): McpToolResult {
  if (error instanceof SapApiError) {
    const statusLine = error.status > 0 ? `${error.status} ${error.statusText}`.trim() : error.statusText;
    let text = `SAP API Error [${statusLine}]: ${truncateText(error.message, MAX_MESSAGE_CHARS)}\nMethod: ${error.method}\nPath: ${redactUrl(error.url)}`;
    const body = describeBody(error.responseBody);
    if (body && body !== error.message) text += `\nResponse: ${body}`;
    return errorResult(error.code, text, { quoted: true, retryAfterMs: error.retryAfterMs });
  }
  if (error instanceof ToolInputError) return errorResult(error.code, error.message, { quoted: error.quoted });
  if (error instanceof ODataInputError) return errorResult("INVALID_REQUEST", error.message, { quoted: true });
  if (isAbortError(error)) return errorResult("CANCELLED", "The request was cancelled before it completed.");
  const message = error instanceof Error ? error.message : String(error);
  return errorResult("INTERNAL_ERROR", `Unexpected error: ${truncateText(message, MAX_MESSAGE_CHARS)}`, {
    quoted: true,
  });
}
