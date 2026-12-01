# ADR 0006 — Structured logs, metrics and tracing

- Status: Accepted
- Findings: O1, O2, S6 (log hygiene)

## Context

Logs went only through MCP `notifications/message` with a stderr fallback that dropped every error
except "Not connected"; domain clients had no logger at all. The MCP 2026-07-28 revision deprecates
the Logging feature and recommends stderr or OpenTelemetry instead.

## Decision

- **Logs**: one JSON object per line on **stderr** (stdout stays reserved for MCP frames on
  STDIO). Schema: `timestamp, level, event, message?, toolName?, domain?, sessionId?, requestId?,
  durationMs?, outcome?, errorCode?` plus event-specific fields. Values are redacted (credentials,
  cookies, tokens, query values) before serialization; payloads are never logged at info or above.
  `sessionId` is a non-reversible reference (SHA-256 prefix), never the raw session id.
  Forwarding to the MCP client is kept as a best-effort secondary sink for compatibility.
- **Audit**: every write or destructive call emits `event: "audit"` with subject, tool, action,
  target identifiers, outcome and timestamp — no payloads.
- **Metrics**: Prometheus text exposition from a small in-process registry (counters, gauges,
  histograms; bounded label sets: tool, domain, outcome, code, method, status class). Served on a
  separate listener (`MCP_METRICS_PORT`, bound to `MCP_METRICS_HOST`, default 127.0.0.1) and off unless
  configured. `prom-client` was not added: the needed subset is small and dependency-free.
- **Tracing**: `@opentelemetry/api` only (no SDK at runtime). One SERVER span per tool call named
  after the OpenTelemetry MCP semantic conventions (Development stability): `tools/call <tool>` with
  `mcp.method.name`, `gen_ai.tool.name`, `gen_ai.operation.name=execute_tool`, `jsonrpc.request.id`
  and `error.type`, plus `sap.domain`, `mcp.tool.access`, `mcp.tool.outcome` and `mcp.session.ref`
  (a SHA-256 prefix instead of the raw `mcp.session.id`). One CLIENT span `SAP <METHOD>` per
  upstream attempt with the stable HTTP client attributes (`http.request.method`,
  `server.address`, `server.port`, `url.path`, `url.query` with values masked,
  `http.response.status_code`). W3C `traceparent` is injected into SAP requests and extracted from
  request `_meta` (2026-07-28 convention). The OAuth2 token and CSRF calls are not traced. Without
  a registered SDK the API is a no-op; operators enable export by preloading an OpenTelemetry SDK
  (operations runbook). Verified end to end on the built server with a preloaded tracer provider.
- **Correlation**: `X-Correlation-ID: <sessionRef>.<requestId>` on every SAP request.
- **Health**: `/livez` (process), `/readyz` (`ready`; `degraded` when a domain circuit is not closed
  or a domain failed to load, still 200; `draining` with 503), `/health` kept for compatibility
  without internal counts. Per-domain registration and circuit state and the in-flight count are on
  `/status` of the metrics listener only, not on the public port.

## Consequences

Log output changes from `[MCP-INFO] text` lines to JSON (breaking for log parsers). Dashboards can
be built on the documented metric names.
