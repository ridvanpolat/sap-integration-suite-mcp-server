# ADR 0004 — Scale-out model and session store

- Status: **Proposed — owner decision required**
- Findings: SC1, SC3

## Context

Streamable HTTP and SSE sessions live in process memory. A request carrying an `Mcp-Session-Id`
created by another replica fails with 404. The current MCP revision (2026-07-28) removes
protocol-level sessions and the `initialize` handshake entirely; the installed SDK (1.32.x)
implements 2025-11-25, where sessions are optional ("stateless mode", `sessionIdGenerator:
undefined`). This server uses no server-initiated requests (sampling, elicitation, roots), so
nothing it does requires a session beyond request/response.

## Options

| Option | Effort | Pros | Cons |
|---|---|---|---|
| A. Sticky sessions at the gateway (hash on `Mcp-Session-Id`) | none in code | works today | uneven load, sessions lost on pod restart, SSE inherently sticky |
| B. Stateless Streamable HTTP (new transport + server per request) | small | any replica serves any request, matches 2026-07-28 | no GET notification stream, per-request server construction cost (measured: see performance budget), MCP logging notifications only on the request stream |
| C. External session store (Redis) | large | keeps stateful semantics | new infrastructure; SDK transports are not serializable, so only routing state could move |

## Recommendation

Adopt **B** for horizontal scale (behind a feature flag first), keep **A** as interim for SSE
(deprecated) and for existing stateful clients. Do not adopt C. This record does not add any
infrastructure.

## Groundwork implemented (reversible; adds a default quota of 20 sessions per client)

- `SessionStore` interface with an in-memory implementation; idle timeout, global cap and
  per-client quota are configurable (`MCP_SESSION_IDLE_MS`, `MCP_MAX_SESSIONS`,
  `MCP_MAX_SESSIONS_PER_CLIENT`).
- Process-level runtime separated from per-session servers (ADR 0001), so stateless mode only needs
  a transport switch.
