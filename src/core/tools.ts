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
 *      destructive calls — an `audit` event,
 *   7. writes the call's audit records, if the deployment keeps them (docs/adr/0017):
 *      a change is recorded before the handler runs, or it doesn't run,
 *   8. lets a change through only with a person's approval, if the deployment asks for one
 *      (docs/adr/0021).
 */

import type { CallToolResult, McpServer, ServerContext, StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import type { z } from "zod";
import { InvalidArguments, reportInvalid, sentArguments, toolInputSchema } from "./schema.js";
import {
  DEFAULT_SCOPES,
  classifyAccess,
  deriveAnnotations,
  describeAction,
  dispatchField,
  grantedLevel,
  UNLIMITED_ACCESS,
  type AccessLevel,
  type AccessLimits,
  type AccessSpec,
  type AllowedTools,
  type ContentAccess,
  type ScopeNames,
} from "./access.js";
import { authorizeCall, authorizePayload, authorizeTool, refuseMask } from "./authorize.js";
import { addToCatalogue, recordRefusal } from "./refused-calls.js";
import { removedNote, restrictTool, type ToolShape, type ToolView } from "./visibility.js";
import {
  errorCodeOf,
  errorResult,
  toErrorResult,
  type ErrorCode,
  type ErrorDetails,
  type McpToolResult,
} from "./errors.js";
import { dialogOf } from "./approval/dialog.js";
import {
  isQuestion,
  type ApprovalGate,
  type ApprovalRecord,
  type HeldApproval,
  type ToolAnswer,
} from "./approval/gate.js";
import type { Approved, ChangeStates } from "./change-plan/state.js";
import type { AgentAudit, AuditedCall } from "./agent-audit/agent-audit.js";
import type { Identifiers, RecordedNames } from "./agent-audit/identifiers.js";
import type { ResultSource, StructuredData, StructuredMode } from "./results.js";
import { invalidArguments, longestPage, success, withStructuredError, type CursorPage } from "./tool-results.js";
import { auditTargets } from "./redaction.js";
import type { ApiResponse, RequestContext, SapApiClient, SapClient } from "./apiClient.js";
import { noRequests } from "./http/types.js";
import { BulkheadRejectedError, type Bulkhead } from "./http/resilience.js";
import { recordToolOutcome, withToolSpan } from "./tracing.js";
import { identifyCall, requestIds, requestOf, type IdentifiedRequest } from "./caller.js";

// Kept as exports of this module for existing importers.
export { sessionReference } from "./caller.js";
export { authorizeCall, authorizePayload, authorizeTool } from "./authorize.js";
export { auditUnofferedCalls } from "./refused-calls.js";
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
  /** What the operator allows with the content of artifacts (MCP_ALLOW_CONTENT_READS, ADR 0022). */
  readonly content?: ContentAccess | undefined;
  /** Which tools and actions are listed (MCP_TOOL_VISIBILITY, ADR 0013). */
  readonly visibility: ToolVisibility;
  /** The tools and actions this deployment is for (MCP_ALLOWED_TOOLS, ADR 0013); default: all. */
  readonly allowedTools?: AllowedTools | undefined;
  /**
   * Scopes of the caller the server was built for (authenticated HTTP). They only shape the tool
   * list; every call is still checked against the scopes of its own request.
   */
  readonly grantedScopes?: readonly string[];
  /** Byte cap for the text of a result, and for its structured form (MCP_MAX_RESULT_BYTES). */
  readonly maxResultBytes?: number;
  /** Which results also have a structured form (MCP_STRUCTURED_RESULTS, ADR 0016). */
  readonly structuredResults?: StructuredMode;
  /** The deployment that a structured result names. */
  readonly source?: ResultSource;
  /** Per-server limit of concurrent tool calls (MCP_MAX_CONCURRENT_TOOL_CALLS). */
  readonly concurrency?: Bulkhead;
  /** Decides whether a change may run (MCP_APPROVAL, ADR 0021). Without it, the scope is enough. */
  readonly approval?: ApprovalGate | undefined;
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
  return { maxLevel, payload: policy.payloadAccess, tools: policy.allowedTools, content: policy.content };
}

/** Observability sinks of the pipeline; all optional. */
export interface ToolTelemetry {
  readonly logger?: Logger;
  readonly metrics?: ServerMetrics;
  readonly audit?: (fields: LogFields) => void;
  /** The records of MCP_AUDIT_OUTPUT (ADR 0017). */
  readonly agentAudit?: AgentAudit;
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
  /** With an approval. To read it again would only leave time for somebody to change it. */
  readonly approved?: Approved | undefined;
  /** The call only makes a plan, so it ends at its first change (ADR 0021). */
  readonly isPlan?: boolean;
  /** Wraps data into a success result, applying the redaction policy. */
  ok(data: unknown, more?: boolean | ResultOptions): McpToolResult;
  /** The same for SAP's answer as it is, with what is known of it: whether it was cut, and how many entries there are. */
  answer(response: ApiResponse): McpToolResult;
  /** The same for a page that goes on with a cursor: `build` makes one with at most so many entries, until it fits. */
  page(build: (most: number) => CursorPage): McpToolResult;
  /** Says what SAP returned, for a result that is not built with `ok`. The audit record counts a list. */
  found(data: unknown): void;
  /** Adds names to the record of this call that aren't among its arguments, such as the version that `active` stood for. */
  record(names: RecordedNames): void;
  /** Builds an error result with a stable code. */
  fail(code: ErrorCode, message: string, details?: ErrorDetails): McpToolResult;
}

export interface ResultOptions {
  /** SAP has more entries than `data` holds. */
  readonly hasMore?: boolean;
  /** Number of matches, when SAP counted them. */
  readonly totalCount?: number;
  /** The request that `data` answers, for rows that don't say what they are. SAP's answer as `more` has all three. */
  readonly url?: string;
  /** The same result under the names of the tool's output schema. */
  readonly structured?: StructuredData;
  /** What this server adds to SAP's answer, as a second text. Programs that read the first find it as it was. */
  readonly added?: object;
}

export type ToolArgs<S extends ToolShape> = z.infer<z.ZodObject<S>>;

/** A setting that has to turn a tool on. */
export interface OptIn {
  readonly setting: string;
  readonly isOn: (config: EnvConfig) => boolean;
}

export interface ToolDefinition<S extends ToolShape = ToolShape> {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: S;
  /** Declares `structuredContent` (see `toolOutputSchema`); every success then passes `structured`. */
  readonly outputSchema?: StandardSchemaWithJSON;
  readonly access: AccessSpec;
  /** Without it, the tool is there wherever its service is configured. */
  readonly optIn?: OptIn;
  /**
   * The arguments that name an object in SAP, with their place in an audit record (ADR 0017). The
   * record shows them and no other argument, so leave out free text, search values and secrets.
   */
  readonly identifiers: Identifiers<S>;
  /**
   * How to read what a change would meet in SAP (ADR 0021), for each action that changes something. A
   * change without it can't be planned, and a deployment that asks for approvals refuses it.
   */
  readonly changes?: ChangeStates;
  /** The service that a call goes to, for a tool that isn't part of one. */
  readonly serviceOf?: (args: Readonly<Record<string, unknown>>) => unknown;
  /** All mutating actions can be repeated without additional effect. */
  readonly idempotent?: boolean;
  /** The tool reaches third parties beyond the configured SAP tenant. */
  readonly openWorld?: boolean;
  /** Additional output keys to mask (e.g. Key-Value Map `value`). */
  readonly redactKeys?: readonly string[];
  /** The tool looks at each value itself and masks what is a secret, so its result isn't masked by names in other fields. */
  readonly masksValues?: boolean;
  /** Arguments that are a secret in this call because of what another one says. A plan masks them, also in the request. */
  readonly secretArguments?: (args: Readonly<Record<string, unknown>>) => readonly string[];
  /** Paths of SAP's operations that take a POST and change nothing, so that a reading call can send it (ADR 0024). */
  readonly checks?: readonly string[];
  /** How many requests a call sends to SAP, by kind of call. docs/tools.md shows it, and a test counts them. */
  readonly sapRequests?: Readonly<Record<string, string>>;
  /** Paragraphs for docs/tools.md alone: whoever writes a program needs them, and a model doesn't. */
  readonly details?: readonly string[];
  /** Arguments with a file in base64, of all actions or by action. A plan shows its size and hash (ADR 0021). */
  readonly fileArguments?: readonly string[] | Readonly<Record<string, readonly string[]>>;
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

/** False for a tool that a setting has to turn on, as long as it doesn't. */
export const isTurnedOn = ({ optIn }: Pick<ToolDefinition, "optIn">, config: EnvConfig | undefined): boolean =>
  !optIn || (config !== undefined && optIn.isOn(config));

/** The tools that MCP_ALLOWED_TOOLS names although the setting that turns them on is off. */
export const namedButOff = (tools: readonly Pick<ToolDefinition, "name" | "optIn">[], config: EnvConfig) =>
  tools.flatMap(({ name, optIn }) =>
    optIn && !optIn.isOn(config) && config.allowedTools?.has(name)
      ? [{ name, reason: `MCP_ALLOWED_TOOLS names it, but it isn't there without ${optIn.setting}=true.` }]
      : [],
  );

/** Identity helper that keeps the argument types of a tool definition. */
export function defineTool<S extends ToolShape>(definition: ToolDefinition<S>): ToolDefinition<S> {
  return definition;
}

const NEVER_ABORTED = new AbortController().signal;

/**
 * Codes with which this server refuses a call after its first checks. A handler can do that as well: the
 * export tool decides from the requested path.
 */
const REFUSED_LATE: ReadonlySet<string> = new Set<ErrorCode>([
  "PAYLOAD_ACCESS_DISABLED",
  "AUDIT_UNAVAILABLE",
  "APPROVAL_REQUIRED",
  "APPROVAL_INVALID",
  "APPROVAL_DECLINED",
]);

/** How a call ended, for the log and the metrics. */
function outcomeOf(answer: ToolAnswer, denied: boolean) {
  if (isQuestion(answer)) return { outcome: "asked" } as const;
  if (!answer.isError) return { outcome: "success" } as const;
  const errorCode = errorCodeOf(answer);
  return { outcome: denied || REFUSED_LATE.has(errorCode ?? "") ? "denied" : "error", errorCode } as const;
}

/** For the `audit` event, which names who approved even where no audit records are kept. */
const approvalFields = ({ mode, id, approver, ticket }: ApprovalRecord): LogFields => ({
  approvalMode: mode,
  approvalId: id,
  approver,
  ticket,
});

/** How a call ended. `approval`: the one that it used, or asks its user for. */
interface Executed {
  readonly answer: ToolAnswer;
  readonly approval?: ApprovalRecord | undefined;
}

async function execute<S extends ToolShape>(
  definition: ToolDefinition<S>,
  args: ToolArgs<S>,
  extra: ToolExtra | undefined,
  context: RequestContext & { readonly signal: AbortSignal },
  policy: ToolPolicy,
  deps: ToolDeps,
  audited: AuditedCall | undefined,
  sent: unknown,
): Promise<Executed> {
  const { signal } = context;
  let release: (() => void) | undefined;
  let approved: HeldApproval | undefined;
  try {
    release = await policy.concurrency?.acquire(signal);
  } catch (err) {
    if (err instanceof BulkheadRejectedError) {
      const text = "Too many concurrent tool calls in this session; retry when earlier calls finish.";
      return { answer: errorResult("CONCURRENCY_LIMIT", text) };
    }
    return { answer: toErrorResult(err) };
  }
  try {
    const refused = context.readOnly ? undefined : refuseMask(args);
    if (refused) return { answer: refused };
    if (policy.approval && !context.readOnly) {
      const { domain: service = "unknown", config } = deps;
      const client = deps.resolveClient();
      const call = { definition, args, sent, service, client, source: policy.source, config, context };
      const decision = await policy.approval.decide({ call, request: extra });
      if ("answer" in decision) return { answer: decision.answer, approval: decision.asked };
      approved = decision;
    }
    // Without an approval, nothing has been sent to SAP yet, not even the request for a token.
    if (audited && !(await audited.announce(approved?.record))) {
      const text =
        "This server records every change before it starts, and it can't write that record now. Nothing was changed.";
      return { answer: errorResult("AUDIT_UNAVAILABLE", text) };
    }
    approved?.reservation.use();
    let client: SapClient | undefined;
    const ctx: ToolContext = {
      // Resolved on first use: a call rejected during validation never builds a client.
      get client() {
        client ??= deps.resolveClient().withContext(context);
        return client;
      },
      signal,
      request: context,
      config: deps.config,
      approved: approved?.approved,
      ok: (data, more) => {
        const options = typeof more === "object" ? more : { hasMore: more };
        audited?.found(data, options.structured?.items);
        return success(definition, args, policy, data, options);
      },
      answer: (response) => ctx.ok(response.data, response),
      page: (build) => {
        const { data, structured } = longestPage(definition, args, policy, build);
        return ctx.ok(data, { structured });
      },
      found: (data) => audited?.found(data),
      record: (names) => audited?.name(names),
      fail: errorResult,
    };
    return { answer: await definition.handler(args, ctx), approval: approved?.record };
  } catch (err) {
    return { answer: toErrorResult(err), approval: approved?.record };
  } finally {
    approved?.reservation.release();
    release?.();
  }
}

/** Runs one tool call through the pipeline. `sent`: the arguments before validation. Exported for unit tests. */
export async function runToolCall<S extends ToolShape>(
  definition: ToolDefinition<S>,
  args: ToolArgs<S>,
  extra: ToolExtra | undefined,
  deps: ToolDeps,
  sent: unknown = args,
): Promise<ToolAnswer> {
  const policy = deps.policy ?? DEFAULT_TOOL_POLICY;
  const telemetry = deps.telemetry ?? {};
  const record = args as Readonly<Record<string, unknown>>;
  const level = classifyAccess(definition.access, record);
  const action = describeAction(definition.access, record);
  const domain = deps.domain ?? "unknown";
  const { sessionId, requestId } = requestIds(extra, policy.sessionId);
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
        const audited = telemetry.agentAudit?.toolCall({
          tool: definition,
          sent,
          args: record,
          service: deps.domain,
          auth: extra?.authInfo,
          ids: identity,
        });
        const denial =
          authorizeTool(definition.name, record, policy) ??
          authorizeCall(definition.name, level, action, policy, extra?.authInfo?.scopes) ??
          authorizePayload(definition.name, action, definition.access, record, policy) ??
          audited?.refusal;
        const context = {
          signal: extra?.signal ?? NEVER_ABORTED,
          headers: call.headers,
          log: { ...identity, toolName: definition.name, sessionId, requestId },
          requests: noRequests(),
          readOnly: level === "read",
          checks: definition.checks,
        };
        const { answer, approval }: Executed = denial
          ? { answer: denial }
          : await execute(definition, args, extra, context, policy, deps, audited, sent);
        const { outcome, errorCode } = outcomeOf(answer, denial !== undefined);
        if (outcome === "asked") await audited?.asked(approval);
        else await audited?.end({ failed: outcome !== "success", errorCode, requests: context.requests });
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
        if (level !== "read" || outcome === "denied") {
          telemetry.audit?.({
            ...identity,
            ...(approval && approvalFields(approval)),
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
        const once = context.requests.changes > 0 || approval !== undefined;
        return isQuestion(answer) ? answer : withStructuredError(answer, policy, once);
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
  const limits =
    policy.visibility === "all"
      ? { ...UNLIMITED_ACCESS, tools: policy.allowedTools, content: policy.content }
      : accessLimits(policy);
  const view: ToolView | undefined = isTurnedOn(definition, deps.config) ? restrictTool(definition, limits) : undefined;
  const entry = { definition, view, deps, policy };
  addToCatalogue(server, entry);
  if (!view) return false;
  const { agentAudit } = deps.telemetry ?? {};
  server.registerTool(
    definition.name,
    {
      description: `${definition.description}${removedNote(view)}`,
      inputSchema: reportInvalid(toolInputSchema(view.inputSchema)),
      outputSchema: policy.structuredResults === "off" ? undefined : definition.outputSchema,
      annotations: deriveAnnotations(view.access, {
        idempotent: definition.idempotent,
        openWorld: definition.openWorld,
      }),
    },
    async (args: unknown, ctx: ServerContext) => {
      const { approval } = policy;
      const request = { ...requestOf(ctx), ...(approval && { dialog: dialogOf(server, ctx) }) };
      if (!(args instanceof InvalidArguments)) {
        const valid = args as ToolArgs<S>;
        const answer = await runToolCall(definition, valid, request, deps, sentArguments(valid));
        const error = approval?.errorFor(answer, request);
        if (error) throw error;
        return answer;
      }
      if (agentAudit) await recordRefusal(agentAudit, entry, args.sent, request, policy.sessionId);
      return invalidArguments(definition.name, args, policy);
    },
  );
  return true;
}
