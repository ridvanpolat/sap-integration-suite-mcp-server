/**
 * src/core/tracing.ts
 *
 * OpenTelemetry tracing through the API package only: without a registered
 * SDK every call is a no-op. Operators enable export by preloading the
 * OpenTelemetry Node SDK (docs/operations.md).
 *   - one SERVER span per tool call (`tools/call <name>`, attributes after the
 *     OpenTelemetry MCP semantic conventions, Development stability), parented
 *     on the W3C trace context in the request `_meta` (MCP 2026-07-28 convention)
 *   - one CLIENT span per SAP request attempt, with `traceparent` injected
 *     into the outgoing headers
 */

import { randomBytes } from "node:crypto";
import { SpanKind, SpanStatusCode, context, propagation, trace, type Attributes, type Span } from "@opentelemetry/api";
import { redactQuery } from "./redaction.js";
import { packageVersion, PRODUCT_NAME } from "../version.js";

const tracer = () => trace.getTracer(PRODUCT_NAME, packageVersion());

function carrierFrom(meta: unknown): Record<string, string> {
  const carrier: Record<string, string> = {};
  if (meta && typeof meta === "object") {
    for (const key of ["traceparent", "tracestate", "baggage"]) {
      const value = (meta as Record<string, unknown>)[key];
      if (typeof value === "string") carrier[key] = value;
    }
  }
  return carrier;
}

const TRACEPARENT = /^[0-9a-f]{2}-([0-9a-f]{32})-[0-9a-f]{16}-[0-9a-f]{2}$/;

export interface CallTrace {
  /** W3C trace id of the call: logged with the call and with each of its SAP requests. */
  readonly traceId: string;
  /** `traceparent` to send to SAP when no tracing SDK propagates one. */
  readonly traceparent?: string;
}

/** The trace that the caller names in the request `_meta`; undefined without a valid one. */
export function callerTrace(meta: unknown): CallTrace | undefined {
  const traceparent = carrierFrom(meta)["traceparent"];
  const traceId = traceparent ? TRACEPARENT.exec(traceparent)?.[1] : undefined;
  return traceId && !/^0+$/.test(traceId) ? { traceId, traceparent } : undefined;
}

/**
 * The trace a tool call belongs to. With a registered tracing SDK it is the span's trace, and the
 * SDK injects `traceparent` into each SAP request. Without one, the caller's `traceparent` from the
 * request `_meta` is passed on unchanged, or a new trace is started, so that a call can always be
 * followed from the client through this server's logs to SAP.
 */
export function traceContextOf(span: Span, meta: unknown): CallTrace {
  const spanContext = span.spanContext();
  if (trace.isSpanContextValid(spanContext)) return { traceId: spanContext.traceId };
  const incoming = callerTrace(meta);
  if (incoming) return incoming;
  const started = randomBytes(16).toString("hex");
  return { traceId: started, traceparent: `00-${started}-${randomBytes(8).toString("hex")}-01` };
}

/** Runs `fn` inside a SERVER span parented on the caller's trace context; the span is always ended. */
async function withServerSpan<T>(
  name: string,
  attributes: Attributes,
  meta: unknown,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const parent = propagation.extract(context.active(), carrierFrom(meta));
  return tracer().startActiveSpan(name, { kind: SpanKind.SERVER, attributes }, parent, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Runs `fn` inside a tool span; the span records the outcome and is always ended. */
export function withToolSpan<T>(
  toolName: string,
  attributes: Attributes,
  meta: unknown,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  return withServerSpan(
    `tools/call ${toolName}`,
    {
      "mcp.method.name": "tools/call",
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": toolName,
      ...attributes,
    },
    meta,
    fn,
  );
}

/** Runs `fn` inside the span of one resource read. */
export function withResourceSpan<T>(
  uri: string,
  attributes: Attributes,
  meta: unknown,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  // The URI is an attribute, not part of the span name (OpenTelemetry MCP conventions).
  return withServerSpan(
    "resources/read",
    { "mcp.method.name": "resources/read", "mcp.resource.uri": uri, ...attributes },
    meta,
    fn,
  );
}

/**
 * OpenTelemetry HTTP client attributes of an upstream request: host and port, path and
 * query as separate attributes, query values masked.
 */
export function upstreamAttributes(method: string, url: string): Attributes {
  const target = new URL(url);
  const query = redactQuery(target);
  return {
    "http.request.method": method,
    "server.address": target.hostname.replace(/^\[|\]$/g, ""),
    "server.port": Number(target.port) || (target.protocol === "https:" ? 443 : 80),
    "url.path": target.pathname,
    ...(query ? { "url.query": query } : {}),
  };
}

/** Runs one SAP request attempt inside a CLIENT span and injects trace headers. */
export async function withUpstreamSpan<T>(
  attributes: Attributes,
  headers: Record<string, string>,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const method = String(attributes["http.request.method"] ?? "HTTP");
  return tracer().startActiveSpan(`SAP ${method}`, { kind: SpanKind.CLIENT, attributes }, async (span) => {
    propagation.inject(context.active(), headers);
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({ code: SpanStatusCode.ERROR });
      throw err;
    } finally {
      span.end();
    }
  });
}

/** Records the outcome of a tool call on its span. */
export function recordToolOutcome(
  span: Span,
  outcome: "success" | "asked" | "error" | "denied",
  errorCode?: string,
): void {
  span.setAttribute("mcp.tool.outcome", outcome);
  if (errorCode) span.setAttribute("error.type", errorCode);
  if (outcome === "error" || outcome === "denied") span.setStatus({ code: SpanStatusCode.ERROR, message: errorCode });
}
