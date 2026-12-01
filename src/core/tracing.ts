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

import { SpanKind, SpanStatusCode, context, propagation, trace, type Attributes, type Span } from "@opentelemetry/api";
import { redactQuery } from "./redaction.js";
import { packageVersion } from "../version.js";

const tracer = () => trace.getTracer("sap-integration-suite-mcp-server", packageVersion());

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

/** Runs `fn` inside a tool span; the span records the outcome and is always ended. */
export async function withToolSpan<T>(
  toolName: string,
  attributes: Attributes,
  meta: unknown,
  fn: (span: Span) => Promise<T>,
): Promise<T> {
  const parent = propagation.extract(context.active(), carrierFrom(meta));
  return tracer().startActiveSpan(
    `tools/call ${toolName}`,
    {
      kind: SpanKind.SERVER,
      attributes: {
        "mcp.method.name": "tools/call",
        "gen_ai.operation.name": "execute_tool",
        "gen_ai.tool.name": toolName,
        ...attributes,
      },
    },
    parent,
    async (span) => {
      try {
        return await fn(span);
      } catch (err) {
        span.recordException(err instanceof Error ? err : new Error(String(err)));
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        span.end();
      }
    },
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
export function recordToolOutcome(span: Span, outcome: "success" | "error" | "denied", errorCode?: string): void {
  span.setAttribute("mcp.tool.outcome", outcome);
  if (errorCode) span.setAttribute("error.type", errorCode);
  if (outcome !== "success") span.setStatus({ code: SpanStatusCode.ERROR, message: errorCode });
}
