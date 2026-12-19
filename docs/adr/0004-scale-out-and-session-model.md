# ADR 0004 — Scale-out model and session store

- Status: **Accepted** — owner decision of 2026-12-19: option B, opt-in (`MCP_STATELESS=true`)
  since 2.1.0; A stays the default; C rejected. Since the move to MCP 2026-07-28
  ([ADR 0012](0012-major-dependency-upgrades.md)) this record applies to clients of the earlier
  revisions only: requests of 2026-07-28 have no session and are always served as in option B.
- Findings: SC1, SC3

## Context

Streamable HTTP sessions live in process memory. A request carrying an `Mcp-Session-Id`
created by another replica fails with 404. The current MCP revision (2026-07-28) removes
protocol-level sessions and the `initialize` handshake entirely; the SDK installed when this was
decided (1.32.x) implemented 2025-11-25, where sessions are optional ("stateless mode", `sessionIdGenerator:
undefined`). This server uses no server-initiated requests (sampling, elicitation, roots), so
nothing it does requires a session beyond request/response.

## Options

| Option | Effort | Pros | Cons |
|---|---|---|---|
| A. Sticky sessions at the gateway (hash on `Mcp-Session-Id`) | none in code | works today | uneven load, sessions lost on pod restart |
| B. Stateless Streamable HTTP (new transport + server per request) | small | any replica serves any request, matches 2026-07-28 | no GET notification stream, per-request server construction cost (measured: see performance budget), MCP logging notifications only on the request stream |
| C. External session store (Redis) | large | keeps stateful semantics | new infrastructure; SDK transports are not serializable, so only routing state could move |

## Decision

**B**, behind the flag `MCP_STATELESS` (default `false`). **A** stays the default for existing
stateful clients. **C** is not adopted; this record adds no infrastructure.

## Implementation (2.1.0)

- `POST /mcp` builds a server and a transport without a session id for each request and closes both
  when the response ends. Authentication, scopes, the rate limit, the Host and Origin checks and the
  body limit apply to every request as before.
- `GET` and `DELETE /mcp` answer 405 with `Allow: POST`; a session id sent by a client is ignored.
- While draining, new requests receive 503 with `Retry-After: 5`, so the load balancer retries on
  another replica; requests in progress finish within the grace period.
- Each request gets a random identifier in place of the session id, so logs, audit records and the
  `X-Correlation-ID` sent to SAP stay distinct per request (only its hash is written).
- Closing the request (client disconnect or shutdown) aborts its SAP request. A
  `notifications/cancelled` arrives as a separate request at another server and has no effect.
- Not available without a session: the notification stream, `logging/setLevel` beyond one request,
  the session limits and the `mcp_sessions_*` metrics. `MCP_MAX_CONCURRENT_TOOL_CALLS` applies per
  request.
- Tests: `tests/transports/stateless-http.test.ts` serves one client from two replicas that share
  nothing, and covers the SDK client, 405, draining, scopes, correlation and cancellation.

## Groundwork (2.0.0; adds a default quota of 20 sessions per client)

- `SessionStore` interface with an in-memory implementation; idle timeout, global cap and
  per-client quota are configurable (`MCP_SESSION_IDLE_MS`, `MCP_MAX_SESSIONS`,
  `MCP_MAX_SESSIONS_PER_CLIENT`).
- Process-level runtime separated from per-session servers (ADR 0001), so stateless mode only needs
  a transport switch.
