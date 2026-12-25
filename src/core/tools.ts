/**
 * src/core/tools.ts
 *
 * Tool definition helper and call pipeline. Every tool is registered through
 * `registerTool()`, which
 *   1. derives MCP annotations from the tool's access specification,
 *   2. classifies each call (read / write / destructive) and rejects it before
 *      any upstream request when the deployment's list of tools, the read-only
 *      profile, the caller's scopes or the payload switch forbid it; the tool is
 *      also registered only with the actions of that list and, with the default
 *      visibility, the actions the caller may use,
 *   3. bounds concurrent calls per session,
 *   4. hands the handler a request-scoped client (cancellation signal,
 *      correlation and trace headers, caller identity for the request log) and
 *      result helpers that apply the redaction policy,
 *   5. maps every thrown error through the single error path,
 *   6. records a span, a `tool.call` log record, metrics and — for write and
 *      destructive calls — an audit record.
 */

import type { AuthInfo, CallToolResult, McpServer, ServerContext } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { toolInputSchema } from "./schema.js";
import {
  DEFAULT_SCOPES,
  classifyAccess,
  deriveAnnotations,
  describeAction,
  grantedLevel,
  isAllowed,
  returnsPayload,
  scopeSatisfied,
  UNLIMITED_ACCESS,
  type AccessLevel,
  type AccessLimits,
  type AccessSpec,
  type AllowedTools,
  type ScopeNames,
} from "./access.js";
import { offersCall, removedNote, restrictTool, type ToolShape, type ToolView } from "./visibility.js";
import { errorResult, toErrorResult, type ErrorCode, type McpToolResult } from "./errors.js";
import { isSensitiveKey, redactSensitive } from "./redaction.js";
import {
  DEFAULT_MAX_RESULT_BYTES,
  createMcpSuccessResult,
  type RequestContext,
  type SapApiClient,
  type SapClient,
} from "./apiClient.js";
import { BulkheadRejectedError, type Bulkhead } from "./http/resilience.js";
import { recordToolOutcome, withToolSpan } from "./tracing.js";
import {
  callerClient,
  callerSubject,
  identifyCall,
  requestOf,
  sessionReference,
  type IdentifiedRequest,
} from "./caller.js";

// Kept as an export of this module for existing importers.
export { sessionReference } from "./caller.js";
import type { EnvConfig } from "../config/env.js";
import type { LogFields, Logger } from "./logger.js";
import type { ServerMetrics } from "./metrics.js";

export type ToolProfile = "full" | "read-only";

/** "permitted": a caller is offered only the tools and actions it may use; "all": every tool is listed. */
export type ToolVisibility = "permitted" | "all";

/** Per-server policy applied to every tool call. */
export interface ToolPolicy {
  readonly profile: ToolProfile;
  /** True on authenticated HTTP sessions: the caller's token scopes are checked per call. */
  readonly enforceScopes: boolean;
  readonly scopes: ScopeNames;
  /** Mask credential-like fields in model-facing output (ADR 0008). */
  readonly redactSecrets: boolean;
  /** Allow calls that return business payloads (MCP_ALLOW_PAYLOAD_ACCESS, ADR 0013). */
  readonly payloadAccess: boolean;
  /** Which tools and actions are listed (MCP_TOOL_VISIBILITY, ADR 0013). */
  readonly visibility: ToolVisibility;
  /** The tools and actions this deployment is for (MCP_ALLOWED_TOOLS, ADR 0013); default: all. */
  readonly allowedTools?: AllowedTools | undefined;
  /**
   * Scopes of the caller the server was built for (authenticated HTTP). They only shape the tool
   * list; every call is still checked against the scopes of its own request.
   */
  readonly grantedScopes?: readonly string[];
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
  payloadAccess: false,
  visibility: "permitted",
};

/** What the policy lets the caller of this server do; it decides which tools and actions are listed. */
export function accessLimits(policy: ToolPolicy): AccessLimits {
  let maxLevel: AccessLevel = "destructive";
  if (policy.profile === "read-only") maxLevel = "read";
  else if (policy.enforceScopes && policy.grantedScopes) {
    // A caller without any scope of this server never reaches a tool; list the read view.
    maxLevel = grantedLevel(policy.grantedScopes, policy.scopes) ?? "read";
  }
  return { maxLevel, payload: policy.payloadAccess, tools: policy.allowedTools };
}

/** Observability sinks of the pipeline; all optional. */
export interface ToolTelemetry {
  readonly logger?: Logger;
  readonly metrics?: ServerMetrics;
  readonly audit?: (fields: LogFields) => void;
  /** Process lifecycle: in-flight calls are tracked for graceful shutdown. */
  readonly lifecycle?: { inFlight: number };
}

/** The parts of the MCP request a tool call is served for (see `requestOf`). */
export type ToolExtra = IdentifiedRequest;

export interface ToolContext {
  /** Request-scoped client for the tool's SAP domain (cancellation signal, correlation header). */
  readonly client: SapClient;
  /** Aborted when the MCP request is cancelled. */
  readonly signal: AbortSignal;
  /** Context of this call for clients the tool builds itself: signal, correlation headers, log identifiers. */
  readonly request: RequestContext;
  /** Application configuration (read-only), when the registrar provides it. */
  readonly config?: EnvConfig;
  /** Wraps data into a success result, applying the redaction policy. */
  ok(data: unknown, hasMore?: boolean): McpToolResult;
  /** Builds an error result with a stable code. */
  fail(code: ErrorCode, message: string): McpToolResult;
}

export type ToolArgs<S extends ToolShape> = z.infer<z.ZodObject<S>>;

export interface ToolDefinition<S extends ToolShape = ToolShape> {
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
export function defineTool<S extends ToolShape>(definition: ToolDefinition<S>): ToolDefinition<S> {
  return definition;
}

const NEVER_ABORTED = new AbortController().signal;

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

async function execute<S extends ToolShape>(
  definition: ToolDefinition<S>,
  args: ToolArgs<S>,
  signal: AbortSignal,
  request: { readonly headers: Record<string, string>; readonly log: LogFields },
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
    const context: RequestContext = { signal, headers: request.headers, log: request.log };
    const ctx: ToolContext = {
      // Resolved on first use: a call rejected during validation never builds a client.
      get client() {
        client ??= deps.resolveClient().withContext(context);
        return client;
      },
      signal,
      request: context,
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

function dispatchField(spec: AccessSpec): string | undefined {
  return "field" in spec ? spec.field : undefined;
}

/** Runs one tool call through the pipeline. Exported for unit tests. */
export async function runToolCall<S extends ToolShape>(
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
        // Every SAP request of this call carries the identifiers, and its log record names the caller.
        const call = identifyCall(span, extra, policy.sessionId);
        const identity = call.fields;
        const denial =
          authorizeTool(definition.name, record, policy) ??
          authorizeCall(definition.name, level, action, policy, extra?.authInfo?.scopes) ??
          authorizePayload(definition.name, action, definition.access, record, policy);
        const result =
          denial ??
          (await execute(
            definition,
            args,
            extra?.signal ?? NEVER_ABORTED,
            { headers: call.headers, log: { ...identity, toolName: definition.name, sessionId, requestId } },
            policy,
            deps,
          ));
        const errorCode = result.isError ? errorCodeOf(result) : undefined;
        // A handler can refuse by policy as well: the export tool decides from the requested path.
        const refused = denial !== undefined || errorCode === "PAYLOAD_ACCESS_DISABLED";
        const outcome = refused ? "denied" : result.isError ? "error" : "success";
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
          ...identity,
        };
        if (outcome === "error") telemetry.logger?.warn("tool.call", fields);
        else telemetry.logger?.info("tool.call", fields);
        telemetry.metrics?.toolCalls.inc({ tool: definition.name, domain, outcome });
        telemetry.metrics?.toolDuration.observe({ tool: definition.name, domain }, durationMs / 1000);
        if (errorCode) telemetry.metrics?.toolErrors.inc({ tool: definition.name, domain, code: errorCode });
        if (level !== "read" || refused) {
          telemetry.audit?.({
            ...identity,
            toolName: definition.name,
            action,
            access: level,
            targets: auditTargets(record, dispatchField(definition.access)),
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

/**
 * Registers one tool on the server through the pipeline, with the actions of the deployment's list.
 * With the default visibility the tool is registered as the caller may use it: actions above the
 * caller's level and payload actions without payload access are left out of the input schema, and a
 * tool with nothing left is not registered.
 * @returns false when the tool was not registered.
 */
export function registerTool<S extends ToolShape>(
  server: McpServer,
  deps: ToolDeps,
  definition: ToolDefinition<S>,
): boolean {
  const policy = deps.policy ?? DEFAULT_TOOL_POLICY;
  const view: ToolView | undefined = restrictTool(
    definition,
    policy.visibility === "all" ? { ...UNLIMITED_ACCESS, tools: policy.allowedTools } : accessLimits(policy),
  );
  const catalogue = CATALOGUES.get(server) ?? new Map<string, CatalogueEntry>();
  catalogue.set(definition.name, { definition: definition, view, deps });
  CATALOGUES.set(server, catalogue);
  if (!view) return false;
  server.registerTool(
    definition.name,
    {
      description: `${definition.description}${removedNote(view)}`,
      inputSchema: toolInputSchema(view.inputSchema),
      annotations: deriveAnnotations(view.access, {
        idempotent: definition.idempotent,
        openWorld: definition.openWorld,
      }),
    },
    (args: unknown, ctx: ServerContext) => runToolCall(definition, args as ToolArgs<S>, requestOf(ctx), deps),
  );
  return true;
}

// ---------------------------------------------------------------------------
// Calls to tools and actions that are not offered
// ---------------------------------------------------------------------------

interface CatalogueEntry {
  readonly definition: ToolDefinition;
  /** The tool as registered for the caller; undefined when it is not offered at all. */
  readonly view: ToolView | undefined;
  readonly deps: ToolDeps;
}

/** Every tool definition of a server, offered or not. */
const CATALOGUES = new WeakMap<McpServer, Map<string, CatalogueEntry>>();

/**
 * Writes the audit record for `tools/call` requests that name a tool or an action the server does
 * not offer to the caller. Such a request never reaches the pipeline (the protocol layer answers
 * "tool not found" or "invalid arguments"), so it is recorded here, from the incoming message.
 * It changes nothing about how the request is answered.
 */
export function auditUnofferedCalls(
  server: McpServer,
  message: unknown,
  authInfo?: AuthInfo,
  transportSessionId?: string,
): void {
  const catalogue = CATALOGUES.get(server);
  if (!catalogue) return;
  for (const item of Array.isArray(message) ? message : [message]) {
    const request = item as { method?: unknown; id?: unknown; params?: { name?: unknown; arguments?: unknown } };
    if (!request || typeof request !== "object" || request.method !== "tools/call") continue;
    const entry = typeof request.params?.name === "string" ? catalogue.get(request.params.name) : undefined;
    if (!entry) continue;
    const raw = request.params?.arguments;
    const args = (raw && typeof raw === "object" ? raw : {}) as Readonly<Record<string, unknown>>;
    if (entry.view && offersCall(entry.view, args)) continue;

    const { definition, deps } = entry;
    const policy = deps.policy ?? DEFAULT_TOOL_POLICY;
    const level = classifyAccess(definition.access, args);
    const action = describeAction(definition.access, args);
    const denial =
      authorizeTool(definition.name, args, policy) ??
      authorizeCall(definition.name, level, action, policy, authInfo?.scopes) ??
      authorizePayload(definition.name, action, definition.access, args, policy);
    const domain = deps.domain ?? "unknown";
    const sessionId = sessionReference(transportSessionId ?? policy.sessionId);
    const requestId = typeof request.id === "string" || typeof request.id === "number" ? String(request.id) : undefined;
    deps.telemetry?.audit?.({
      subject: callerSubject(authInfo),
      clientId: callerClient(authInfo),
      toolName: definition.name,
      action,
      access: level,
      targets: auditTargets(args, dispatchField(definition.access)),
      outcome: "denied",
      // NOT_OFFERED: the tool list was built for a caller with fewer rights than this request has.
      errorCode: (denial && errorCodeOf(denial)) ?? "NOT_OFFERED",
      domain,
      sessionId,
      requestId,
      correlationId: `${sessionId}.${requestId ?? "0"}`,
      offered: false,
    });
    deps.telemetry?.metrics?.toolCalls.inc({ tool: definition.name, domain, outcome: "denied" });
  }
}
