/**
 * src/core/tools.ts
 *
 * Tool definition helper and call pipeline. Every tool is registered through
 * `registerTool()`, which
 *   1. derives MCP annotations from the tool's access specification,
 *   2. classifies each call (read / write / destructive) and rejects it before
 *      any upstream request when the read-only profile or the caller's scopes
 *      forbid it,
 *   3. bounds concurrent calls per session,
 *   4. hands the handler a request-scoped client (cancellation signal,
 *      correlation header) and result helpers that apply the redaction policy,
 *   5. maps every thrown error through the single error path,
 *   6. records a span, a `tool.call` log record, metrics and — for write and
 *      destructive calls — an audit record.
 */

import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { z, ZodRawShape } from "zod/v3";
import {
  DEFAULT_SCOPES,
  classifyAccess,
  deriveAnnotations,
  describeAction,
  scopeSatisfied,
  type AccessLevel,
  type AccessSpec,
  type ScopeNames,
} from "./access.js";
import { errorResult, toErrorResult, type ErrorCode, type McpToolResult } from "./errors.js";
import { isSensitiveKey, redactSensitive } from "./redaction.js";
import { DEFAULT_MAX_RESULT_BYTES, createMcpSuccessResult, type SapApiClient, type SapClient } from "./apiClient.js";
import { BulkheadRejectedError, type Bulkhead } from "./http/resilience.js";
import { recordToolOutcome, withToolSpan } from "./tracing.js";
import type { EnvConfig } from "../config/env.js";
import type { LogFields, Logger } from "./logger.js";
import type { ServerMetrics } from "./metrics.js";

export type ToolProfile = "full" | "read-only";

/** Per-server policy applied to every tool call. */
export interface ToolPolicy {
  readonly profile: ToolProfile;
  /** True on authenticated HTTP sessions: the caller's token scopes are checked per call. */
  readonly enforceScopes: boolean;
  readonly scopes: ScopeNames;
  /** Mask credential-like fields in model-facing output (ADR 0008). */
  readonly redactSecrets: boolean;
  /** Byte cap for model-facing result text (MCP_MAX_RESULT_BYTES). */
  readonly maxResultBytes?: number;
  /** Per-server limit of concurrent tool calls (MCP_MAX_CONCURRENT_TOOL_CALLS). */
  readonly concurrency?: Bulkhead;
  /**
   * Identifier for calls whose transport has no session (stateless HTTP: one per request), so that
   * logs and correlation headers stay distinct per request. Only its hash is ever written.
   */
  readonly sessionId?: string;
}

export const DEFAULT_TOOL_POLICY: ToolPolicy = {
  profile: "full",
  enforceScopes: false,
  scopes: DEFAULT_SCOPES,
  redactSecrets: true,
};

/** Observability sinks of the pipeline; all optional. */
export interface ToolTelemetry {
  readonly logger?: Logger;
  readonly metrics?: ServerMetrics;
  readonly audit?: (fields: LogFields) => void;
  /** Process lifecycle: in-flight calls are tracked for graceful shutdown. */
  readonly lifecycle?: { inFlight: number };
}

export type ToolExtra = Partial<RequestHandlerExtra<ServerRequest, ServerNotification>>;

export interface ToolContext {
  /** Request-scoped client for the tool's SAP domain (cancellation signal, correlation header). */
  readonly client: SapClient;
  /** Aborted when the MCP request is cancelled. */
  readonly signal: AbortSignal;
  /** Application configuration (read-only), when the registrar provides it. */
  readonly config?: EnvConfig;
  /** Wraps data into a success result, applying the redaction policy. */
  ok(data: unknown, hasMore?: boolean): McpToolResult;
  /** Builds an error result with a stable code. */
  fail(code: ErrorCode, message: string): McpToolResult;
}

export type ToolArgs<S extends ZodRawShape> = z.infer<z.ZodObject<S>>;

export interface ToolDefinition<S extends ZodRawShape = ZodRawShape> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: S;
  readonly access: AccessSpec;
  /** All mutating actions can be repeated without additional effect. */
  readonly idempotent?: boolean;
  /** The tool reaches third parties beyond the configured SAP tenant. */
  readonly openWorld?: boolean;
  /** Additional output keys to mask (e.g. Key-Value Map `value`). */
  readonly redactKeys?: readonly string[];
  handler(args: ToolArgs<S>, ctx: ToolContext): Promise<CallToolResult>;
}

export interface ToolDeps {
  /** Resolves the domain client lazily (a domain may be registered before it is used). */
  readonly resolveClient: () => SapApiClient;
  readonly policy?: ToolPolicy;
  readonly config?: EnvConfig;
  /** Domain key used in logs, metrics and spans. */
  readonly domain?: string;
  readonly telemetry?: ToolTelemetry;
}

/** Identity helper that keeps the argument types of a tool definition. */
export function defineTool<S extends ZodRawShape>(definition: ToolDefinition<S>): ToolDefinition<S> {
  return definition;
}

const NEVER_ABORTED = new AbortController().signal;

/** Non-reversible reference to a transport session id (logs and correlation headers never carry the raw id). */
export function sessionReference(sessionId: string | undefined): string {
  return sessionId ? createHash("sha256").update(sessionId).digest("hex").slice(0, 16) : "local";
}

function callerSubject(auth: AuthInfo | undefined): string {
  const subject = auth?.extra?.["subject"];
  if (typeof subject === "string" && subject.length > 0) return subject;
  return auth?.clientId ?? "unauthenticated";
}

const PAYLOAD_KEYS =
  /^(payload|body|content|data|value|configuration|config|fields|steps|triggers?|parameters|schedule|transformationPayload|contentZipBase64|cloudEventOptions|description|filter|where|select|expand|orderBy|query)$/i;

/** Target identifiers for audit records: primitive identifiers only, never payloads or secrets. */
export function auditTargets(args: Readonly<Record<string, unknown>>, dispatchField?: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (key === dispatchField || PAYLOAD_KEYS.test(key) || isSensitiveKey(key)) continue;
    if (typeof value === "string") out[key] = value.length > 200 ? `${value.slice(0, 200)}…` : value;
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (Array.isArray(value) && value.every((v) => typeof v === "string" || typeof v === "number"))
      out[key] = value.slice(0, 10);
  }
  return out;
}

function errorCodeOf(result: CallToolResult): string | undefined {
  const first = result.content[0];
  const text = first && first.type === "text" ? first.text : "";
  return /^\[([A-Z_]+)\]/.exec(text)?.[1];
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
  const subject = action ? `"${tool}" (action "${action}")` : `"${tool}"`;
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

async function execute<S extends ZodRawShape>(
  definition: ToolDefinition<S>,
  args: ToolArgs<S>,
  signal: AbortSignal,
  correlationId: string,
  policy: ToolPolicy,
  deps: ToolDeps,
): Promise<CallToolResult> {
  let release: (() => void) | undefined;
  try {
    release = await policy.concurrency?.acquire(signal);
  } catch (err) {
    if (err instanceof BulkheadRejectedError) {
      return errorResult(
        "CONCURRENCY_LIMIT",
        "Too many concurrent tool calls in this session; retry when earlier calls finish.",
      );
    }
    return toErrorResult(err);
  }
  try {
    let client: SapClient | undefined;
    const ctx: ToolContext = {
      // Resolved on first use: a call rejected during validation never builds a client.
      get client() {
        client ??= deps.resolveClient().withContext({ signal, headers: { "X-Correlation-ID": correlationId } });
        return client;
      },
      signal,
      config: deps.config,
      ok: (data, hasMore) =>
        createMcpSuccessResult(
          redactSensitive(data, { enabled: policy.redactSecrets, extraKeys: definition.redactKeys }),
          hasMore,
          undefined,
          policy.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES,
        ),
      fail: (code, message) => errorResult(code, message),
    };
    return await definition.handler(args, ctx);
  } catch (err) {
    return toErrorResult(err);
  } finally {
    release?.();
  }
}

/** Runs one tool call through the pipeline. Exported for unit tests. */
export async function runToolCall<S extends ZodRawShape>(
  definition: ToolDefinition<S>,
  args: ToolArgs<S>,
  extra: ToolExtra | undefined,
  deps: ToolDeps,
): Promise<CallToolResult> {
  const policy = deps.policy ?? DEFAULT_TOOL_POLICY;
  const telemetry = deps.telemetry ?? {};
  const record = args as Readonly<Record<string, unknown>>;
  const level = classifyAccess(definition.access, record);
  const action = describeAction(definition.access, record);
  const domain = deps.domain ?? "unknown";
  const sessionId = sessionReference(extra?.sessionId ?? policy.sessionId);
  const requestId = extra?.requestId !== undefined ? String(extra.requestId) : undefined;
  const started = performance.now();
  const lifecycle = telemetry.lifecycle;
  if (lifecycle) lifecycle.inFlight++;

  try {
    return await withToolSpan(
      definition.name,
      {
        "sap.domain": domain,
        "mcp.tool.access": level,
        // Non-reversible session reference instead of the raw `mcp.session.id` (ADR 0006).
        "mcp.session.ref": sessionId,
        ...(requestId ? { "jsonrpc.request.id": requestId } : {}),
      },
      extra?._meta,
      async (span) => {
        const denial = authorizeCall(definition.name, level, action, policy, extra?.authInfo?.scopes);
        const result =
          denial ??
          (await execute(
            definition,
            args,
            extra?.signal ?? NEVER_ABORTED,
            `${sessionId}.${requestId ?? "0"}`,
            policy,
            deps,
          ));
        const outcome = denial ? "denied" : result.isError ? "error" : "success";
        const errorCode = result.isError ? errorCodeOf(result) : undefined;
        const durationMs = Math.round((performance.now() - started) * 100) / 100;
        recordToolOutcome(span, outcome, errorCode);

        const fields = {
          toolName: definition.name,
          domain,
          sessionId,
          requestId,
          durationMs,
          outcome,
          errorCode,
          access: level,
          action,
        };
        if (outcome === "error") telemetry.logger?.warn("tool.call", fields);
        else telemetry.logger?.info("tool.call", fields);
        telemetry.metrics?.toolCalls.inc({ tool: definition.name, domain, outcome });
        telemetry.metrics?.toolDuration.observe({ tool: definition.name, domain }, durationMs / 1000);
        if (errorCode) telemetry.metrics?.toolErrors.inc({ tool: definition.name, domain, code: errorCode });
        if (level !== "read" || denial) {
          telemetry.audit?.({
            subject: callerSubject(extra?.authInfo),
            toolName: definition.name,
            action,
            access: level,
            targets: auditTargets(record, "field" in definition.access ? definition.access.field : undefined),
            outcome,
            errorCode,
            domain,
            sessionId,
            requestId,
          });
        }
        return result;
      },
    );
  } finally {
    if (lifecycle) lifecycle.inFlight--;
  }
}

/** Registers one tool on the server through the pipeline. */
export function registerTool<S extends ZodRawShape>(
  server: McpServer,
  deps: ToolDeps,
  definition: ToolDefinition<S>,
): void {
  // Widened to the concrete shape type so the SDK's conditional callback type resolves.
  const inputSchema: ZodRawShape = definition.inputSchema;
  server.registerTool(
    definition.name,
    {
      description: definition.description,
      inputSchema,
      annotations: deriveAnnotations(definition.access, {
        idempotent: definition.idempotent,
        openWorld: definition.openWorld,
      }),
    },
    (args: unknown, extra: ToolExtra) => runToolCall(definition, args as ToolArgs<S>, extra, deps),
  );
}
