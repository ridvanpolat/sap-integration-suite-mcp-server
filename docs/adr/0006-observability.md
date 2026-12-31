# ADR 0006 — Structured logs, metrics and tracing

- Status: Accepted
- Findings: O1, O2, S6 (log hygiene)

## Context

Logs went only through MCP `notifications/message` with a stderr fallback that dropped every error
except "Not connected"; domain clients had no logger at all. The MCP 2026-07-28 revision deprecates
the Logging feature and recommends stderr or OpenTelemetry instead.

## Decision

- **Logs**: one JSON object per line on **stderr**, nothing on stdout. Schema: `timestamp, level, event, message?,
  toolName?, domain?, sessionId?, requestId?, durationMs?, outcome?, errorCode?` plus event-specific fields. Values are
  redacted (credentials, cookies, tokens, query values) before serialization; payloads are never logged at info or
  above. `sessionId` is a non-reversible reference (SHA-256 prefix), never the raw session id. No line reaches the MCP
  client: the code that forwards lines to it is kept for compatibility, but a session has written its lines by the time
  its client is connected. A line stays below 16 KB, where container runtimes split it, whatever a caller puts into an
  ID: all fields stay, long values are cut, and `shortened` says so. Credentials are masked before that, because no
  pattern finds a part of one. The patterns see 20,000 characters of a text at most, and mask what is left of a
  credential at that point.
- **Audit**: every write or destructive call, and every call refused by policy, emits
  `event: "audit"` with subject, client application, tool, action, target identifiers, outcome,
  correlation and trace id, and timestamp — no payloads. Calls to tools and actions that are not
  offered to the caller are audited as well (ADR 0013). Since 3.2.0 a stream of its own for a SIEM can be
  turned on ([ADR 0017](0017-agent-audit-records.md)); this event stays as it is.
- **Request log**: every request to SAP emits `event: "sap.request"` with method, path (query values
  masked), status, attempt and duration, plus the fields of the tool call it belongs to:
  `toolName`, `subject`, `clientId`, `correlationId`, `traceId`, `sessionId`, `requestId`. One line
  answers "who made SAP do this, through which tool call". Resource reads are covered the same
  way, with `resource` (the URI) in place of `toolName` and a `resources/read` SERVER span. The server calls SAP with its own
  technical user, so SAP's logs name that user; the correlation and trace ids are what links a SAP
  log entry to the caller here.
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
- **Trace context without an SDK**: when no OpenTelemetry SDK is registered, the caller's
  `traceparent` from the request `_meta` is passed on to SAP unchanged, or a new one is generated per
  tool call, and its trace id is logged as `traceId`. A call can therefore always be followed from
  the client through these logs to SAP, also without a tracing backend.
- **Correlation**: `X-Correlation-ID: <sessionRef>.<requestId>` on every SAP request.
- **Health**: `/livez` (process), `/readyz` (`ready`; `degraded` when a domain circuit is not closed
  or a domain failed to load, still 200; `draining` with 503), `/health` kept for compatibility
  without internal counts. Per-domain registration and circuit state and the in-flight count are on
  `/status` of the metrics listener only, not on the public port.

## Consequences

Log output changes from `[MCP-INFO] text` lines to JSON (breaking for log parsers). Dashboards can
be built on the documented metric names.
