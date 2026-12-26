/**
 * src/core/caller.ts
 *
 * Who is calling, and how one MCP request is identified on its way to SAP: the subject and client
 * application of the validated token, a non-reversible session reference, and the correlation and
 * trace ids that every SAP request of a tool call or resource read carries and is logged with
 * (docs/adr/0006-observability.md).
 */

import { createHash } from "node:crypto";
import type { Span } from "@opentelemetry/api";
import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";
import type { RequestContext } from "./apiClient.js";
import type { Dialog } from "./approval/dialog.js";
import { noRequests, type RequestCounter } from "./http/types.js";
import { traceContextOf } from "./tracing.js";

/** Non-reversible reference to a transport session id (logs and correlation headers never carry the raw id). */
export function sessionReference(sessionId: string | undefined): string {
  return sessionId ? createHash("sha256").update(sessionId).digest("hex").slice(0, 16) : "local";
}

export function callerSubject(auth: AuthInfo | undefined): string {
  const subject = auth?.extra?.["subject"];
  if (typeof subject === "string" && subject.length > 0) return subject;
  return auth?.clientId ?? "unauthenticated";
}

/** The client application of the caller's token, when it differs from the subject. */
export function callerClient(auth: AuthInfo | undefined): string | undefined {
  const clientId = auth?.clientId;
  return clientId && clientId !== "unknown" && clientId !== callerSubject(auth) ? clientId : undefined;
}

/** The parts of an MCP request that identify it. */
export interface IdentifiedRequest {
  readonly sessionId?: string;
  readonly requestId?: string | number;
  readonly _meta?: unknown;
  readonly authInfo?: AuthInfo;
  readonly signal?: AbortSignal;
  /** Set where a change needs its user's word (docs/adr/0021, section 4). */
  readonly dialog?: Dialog;
}

/** The identifying parts of the request a protocol handler is serving. */
export function requestOf(ctx: Partial<ServerContext> | undefined): IdentifiedRequest | undefined {
  if (!ctx) return undefined;
  // A handler called outside the protocol layer (embedders, tests) may come without a request.
  const request: Partial<ServerContext["mcpReq"]> = ctx.mcpReq ?? {};
  return {
    sessionId: ctx.sessionId,
    requestId: request.id,
    _meta: request._meta,
    authInfo: ctx.http?.authInfo,
    signal: request.signal,
  };
}

/** What a request is called in logs, records and `X-Correlation-ID`: its session and its JSON-RPC id. */
export function requestIds(request: IdentifiedRequest | undefined, fallbackSessionId: string | undefined) {
  const sessionId = sessionReference(request?.sessionId ?? fallbackSessionId);
  const requestId = request?.requestId !== undefined ? String(request.requestId) : undefined;
  return { sessionId, requestId, correlationId: `${sessionId}.${requestId ?? "0"}` };
}

export interface CallIdentity {
  /** Session reference and JSON-RPC request id. */
  readonly sessionId: string;
  readonly requestId: string | undefined;
  /** Fields for log and audit records: who called, and the ids sent to SAP. */
  readonly fields: {
    readonly subject: string;
    readonly clientId?: string;
    readonly correlationId: string;
    readonly traceId: string;
  };
  /** Headers for every SAP request of the call. */
  readonly headers: Record<string, string>;
}

/**
 * Identifies one MCP request. `span` is the request's span: with a tracing SDK its trace is used,
 * otherwise the caller's `traceparent` or a new one (see `traceContextOf`).
 */
export function identifyCall(
  span: Span,
  request: IdentifiedRequest | undefined,
  fallbackSessionId: string | undefined,
): CallIdentity {
  const { sessionId, requestId, correlationId } = requestIds(request, fallbackSessionId);
  const trace = traceContextOf(span, request?._meta);
  const clientId = callerClient(request?.authInfo);
  return {
    sessionId,
    requestId,
    fields: {
      subject: callerSubject(request?.authInfo),
      ...(clientId ? { clientId } : {}),
      correlationId,
      traceId: trace.traceId,
    },
    headers: { "X-Correlation-ID": correlationId, ...(trace.traceparent ? { traceparent: trace.traceparent } : {}) },
  };
}

/**
 * Request context of a resource read: the caller and the correlation and trace ids, as for a tool
 * call, so that its SAP requests carry the headers and are logged with the caller. It only reads.
 */
export function resourceRequestContext(
  call: CallIdentity,
  signal: AbortSignal | undefined,
  resource: string,
): RequestContext & { readonly requests: RequestCounter } {
  return {
    signal,
    headers: call.headers,
    log: { ...call.fields, resource, sessionId: call.sessionId, requestId: call.requestId },
    requests: noRequests(),
    readOnly: true,
  };
}
