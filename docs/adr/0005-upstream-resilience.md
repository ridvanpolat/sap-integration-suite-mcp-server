# ADR 0005 — Upstream resilience policy

- Status: Accepted
- Findings: R1–R6

## Decision

| Concern | Policy | Configuration (default) |
|---|---|---|
| Deadline | One deadline per attempt covering connect, headers **and body**, for API, CSRF and OAuth2 calls | `SAP_TIMEOUT_MS` (30000) |
| Cancellation | MCP `notifications/cancelled` and client disconnects abort the upstream call through the tool's `AbortSignal` | — |
| Retries | GET/HEAD and the OAuth2 token call only; on network errors, 429, 502, 503, 504; exponential backoff with full jitter; `Retry-After` (seconds or HTTP date) honoured up to a cap, never retried beyond it | `SAP_RETRY_MAX_ATTEMPTS` (3), `SAP_RETRY_BASE_DELAY_MS` (200), `SAP_RETRY_MAX_DELAY_MS` (5000), `SAP_RETRY_MAX_RETRY_AFTER_MS` (30000) |
| Mutations | never retried automatically (deploys, publishes and creates are not idempotent at SAP) | — |
| 401 | one OAuth2 token refresh and one retry, any method (the request was not processed) | — |
| 403 + CSRF | one CSRF refresh and one retry for mutating calls (existing behaviour) | — |
| Circuit breaker | per domain; opens after consecutive 5xx/network/timeout failures, half-open trial after reset period; 4xx and 429 do not count | `SAP_CIRCUIT_FAILURE_THRESHOLD` (5), `SAP_CIRCUIT_RESET_MS` (30000) |
| Bulkhead | per domain concurrency limit with bounded wait queue; per session concurrent tool calls | `SAP_MAX_CONCURRENCY` (16), `SAP_MAX_QUEUE` (64), `MCP_MAX_CONCURRENT_TOOL_CALLS` (8) |
| Byte limits | upstream bodies streamed with a cap (also before buffering JSON exports); model-facing results capped with a truncation note | `SAP_MAX_RESPONSE_BYTES` (16 MiB), `MCP_MAX_RESULT_BYTES` (1 MiB), `SAP_EXPORT_MAX_BYTES` (15 MiB) |
| CSRF/token state | single-flight refresh that never caches a failure; invalidation scoped to the failing token; every discarded body consumed or cancelled; CSRF GET fallback uses a fresh deadline | — |
| Degradation | a domain that fails to load or whose breaker is open does not affect other domains; readiness reports `degraded` | — |

## Alternatives considered

`p-retry`, `cockatiel` and `opossum` were evaluated; the needed policy is ~250 lines and testable
with the local stub, so no dependency was added.

## Consequences

Worst-case latency of a read is bounded by `attempts × timeout + backoff`; cancellation stops it
immediately. Limits apply to previously unbounded responses (listed as a behaviour change).
