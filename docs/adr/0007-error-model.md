# ADR 0007 — Error model with stable codes

- Status: Accepted

## Decision

Every tool error result starts with a stable code in brackets, followed by a human-readable,
non-leaking message: `[UPSTREAM_NOT_FOUND] SAP API Error [404 Not Found]: …`. The export tool's
existing markers (`[DOMAIN_NOT_CONFIGURED]`, `[INVALID_REQUEST]`, `[PAYLOAD_TOO_LARGE]`) are part of
the same catalogue. One mapping function (`src/core/errors.ts`) converts upstream and internal
failures; SAP's own error message is preserved when present, the raw body is truncated and
redacted, the URL is reduced to method and path with query values masked.

| Code | Meaning |
|---|---|
| `INVALID_REQUEST` | arguments rejected before any upstream call. In the export tool also a format that turns out not to fit SAP's answer (since 4.8.0, [ADR 0008](0008-output-redaction.md#the-export-tool-returns-data-as-json-only)) |
| `DOMAIN_NOT_CONFIGURED` | export tool targets a domain without base URL |
| `FORBIDDEN_BY_PROFILE` | read-only profile blocks a write or destructive action |
| `INSUFFICIENT_SCOPE` | caller's token lacks the scope for the action |
| `PAYLOAD_ACCESS_DISABLED` | the call returns message bodies or stored content, and `MCP_ALLOW_PAYLOAD_ACCESS` is off (since 3.0.0, [ADR 0013](0013-tool-visibility-and-payload-access.md)) |
| `PAYLOAD_TOO_LARGE` | upstream body or result exceeds a byte limit |
| `NOT_AVAILABLE` | SAP doesn't offer the request, in general or on this tenant (since 3.1.0, [ADR 0015](0015-published-requests-only.md)) |
| `UPSTREAM_BAD_REQUEST` | SAP returned 400 |
| `UPSTREAM_UNAUTHORIZED` | SAP returned 401 after one token refresh |
| `UPSTREAM_FORBIDDEN` | SAP returned 403 (after CSRF retry for mutations) |
| `UPSTREAM_NOT_FOUND` | SAP returned 404 |
| `UPSTREAM_CONFLICT` | SAP returned 409 or 412 |
| `UPSTREAM_RATE_LIMITED` | SAP returned 429 and retries were exhausted or not allowed, or a pause after an earlier 429 would take the call past its deadline ([ADR 0005](0005-upstream-resilience.md)) |
| `UPSTREAM_UNAVAILABLE` | 502, 503, 504 or the domain circuit is open |
| `UPSTREAM_ERROR` | any other non-success status |
| `UPSTREAM_TIMEOUT` | deadline exceeded (headers or body) |
| `UPSTREAM_NETWORK_ERROR` | connection failure or reset |
| `UPSTREAM_INVALID_RESPONSE` | malformed JSON or missing token fields |
| `UPSTREAM_URL_REJECTED` | absolute URL outside the configured origin |
| `CONCURRENCY_LIMIT` | bulkhead queue full |
| `RATE_LIMITED` | the server's own request rate toward an SAP service is used up and the call's deadline would pass while waiting (since 3.0.0, [ADR 0005](0005-upstream-resilience.md)) |
| `AUDIT_UNAVAILABLE` | the record that goes before every change can't be written, so SAP wasn't called; only with `MCP_AUDIT_OUTPUT` (since 3.2.0, [ADR 0017](0017-agent-audit-records.md)) |
| `APPROVAL_REQUIRED` | a change without the approval that `MCP_APPROVAL` asks for; SAP wasn't called (since 3.4.0, [ADR 0021](0021-changes-with-approval.md)) |
| `APPROVAL_INVALID` | the approval is forged, expired, used, or for another change, client or server; SAP wasn't called (since 3.4.0) |
| `APPROVAL_DECLINED` | the user said no; nothing was changed (since 3.4.0) |
| `PLAN_STALE` | SAP has changed since the change was approved; nothing was changed (since 3.4.0) |
| `CONTENT_CHANGED` | the integration flow has another content than the one that the caller has read; nothing was deployed (since 4.3.0, [ADR 0024](0024-checking-and-handing-over.md)) |
| `CANCELLED` | the MCP request was cancelled |
| `INTERNAL_ERROR` | unexpected server error |

Since 3.2.0 `structuredContent` carries the same code as `error_code`, with `retryable` and
`retry_after_seconds` ([ADR 0016](0016-structured-results.md#3-errors-say-whether-to-try-again)).

## Consequences

Error texts gained a prefix (breaking for exact string matches; the remainder of the text keeps
its previous wording where safe). Automated clients branch on the code.
