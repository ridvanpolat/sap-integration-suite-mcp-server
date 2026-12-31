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
| Reads that a call can do without | not sent again after a failure, except once after a 401; 10 s for all of them together, with every wait. In the bulkhead they give way: any other request that waits goes first and takes their place in a full queue, and they never have more than half of the slots, or the only one there is. The circuit breaker doesn't count them, and lets them through only while it is closed. For the request rate they count and wait like any other request, and a 429 for one of them pauses every request to that domain. The result says what is missing then | — |
| 401 | one OAuth2 token refresh and one retry, any method (the request was not processed) | — |
| 403 + CSRF | one CSRF refresh and one retry for mutating calls (existing behaviour) | — |
| Circuit breaker | per domain; opens after consecutive 5xx/network/timeout failures, half-open trial after reset period; 4xx and 429 do not count | `SAP_CIRCUIT_FAILURE_THRESHOLD` (5), `SAP_CIRCUIT_RESET_MS` (30000) |
| Bulkhead | per domain concurrency limit with bounded wait queue; per session concurrent tool calls | `SAP_MAX_CONCURRENCY` (16), `SAP_MAX_QUEUE` (64), `MCP_MAX_CONCURRENT_TOOL_CALLS` (8) |
| Request rate | per domain: a burst, then a steady rate (generic cell rate algorithm). A request waits for its slot; a wait longer than the deadline is refused with `[RATE_LIMITED]` without calling SAP. Token and CSRF requests are not counted | `SAP_RATE_LIMIT_PER_MINUTE` (600, 0 = off), `SAP_RATE_LIMIT_BURST` (50) |
| Throttling by SAP | a 429 pauses **every** request to that domain for its `Retry-After` (1 s without the header, 5 min at most), not only the request that received it; when the pause ends, the request rate applies to those that waited. A request that would miss its deadline because of the pause is refused with `[UPSTREAM_RATE_LIMITED]` without calling SAP | — |
| Byte limits | upstream bodies streamed with a cap (also before buffering JSON exports); each form of a result capped between two entries, with a truncation note ([ADR 0016](0016-structured-results.md)) | `SAP_MAX_RESPONSE_BYTES` (16 MiB), `MCP_MAX_RESULT_BYTES` (1 MiB), `SAP_EXPORT_MAX_BYTES` (15 MiB) |
| CSRF/token state | single-flight refresh that never caches a failure; invalidation scoped to the failing token; every discarded body consumed or cancelled; the CSRF token is fetched with `GET` under a deadline of its own ([ADR 0015](0015-published-requests-only.md)) | — |
| Degradation | a domain that fails to load or whose breaker is open does not affect other domains; readiness reports `degraded` | — |

## Alternatives considered

`p-retry`, `cockatiel` and `opossum` were evaluated; the needed policy is ~250 lines and testable
with the local stub, so no dependency was added.

## Request rate limit (added with ADR 0013's release)

Retries and the circuit breaker react to failures; neither keeps a busy agent from spending a
tenant's request quota, which other consumers of the same tenant share. The limit is per domain
and per process: with several replicas each replica has its own budget, so divide the tenant's limit
by the number of replicas. The default of 600 requests a minute is a ceiling for one agent, not a
figure published by SAP; set it from the limits of your tenant and plan. SAP's published limits for
Cloud Integration are in [sap-api-policy.md](../sap-api-policy.md#2-saps-rate-limits).

## Consequences

Worst-case latency of a read is bounded by `attempts × timeout + backoff`; cancellation stops it
immediately. Limits apply to previously unbounded responses (listed as a behaviour change).
