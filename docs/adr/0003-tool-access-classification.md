# ADR 0003 — Tool access classification, annotations and read-only profile

- Status: Accepted
- Findings: S4 (OWASP API5, API6, API7)

## Context

All 46 tools — including package deletion, deployment, queue purge and message consumption that
acknowledges by default — were registered without MCP annotations, without a read-only mode and
without any authorization step.

## Decision

- Every tool declares an **access specification**: one level (`read`, `write`, `destructive`) or a
  per-action map keyed by its dispatch argument (`action`, `detail`, ...). A custom classifier is
  allowed where the level depends on arguments (`sap_em_consume_message` is `destructive` when it
  acknowledges, `write` otherwise). Unknown actions classify as `destructive` (fail safe).
- **Annotations** are derived from the specification and registered through `registerTool()`:
  `readOnlyHint` (all actions read), `destructiveHint` (any destructive action), `idempotentHint`
  (declared), `openWorldHint` (true only where the tool reaches third parties: webhooks, Open
  Connectors instances and formulas).
- **Classification rule**: deletes, purges, undeploys, deploys (they replace the running version),
  restarts, content imports and acknowledgements are destructive; creates, updates and publishes
  are write; everything else is read.
- **Read-only profile**: `MCP_TOOL_PROFILE=read-only` rejects every non-read call with
  `[FORBIDDEN_BY_PROFILE]` before any upstream request (no token or CSRF call either).
- **Scope enforcement** on HTTP with authentication: the tool pipeline requires the
  scope for the classified level (hierarchy per ADR 0002) and returns `[INSUFFICIENT_SCOPE]`.
- **Event Mesh webhooks**: optional `SAP_EM_WEBHOOK_ALLOWED_HOSTS` allowlist (HTTPS only when set).

## Default changed in 2.0.0

`sap_em_consume_message` no longer acknowledges by default (`autoAcknowledge` is `false`), so reading
a message does not remove it. The tool requests consumption with `x-qos: 1` ("at least once"), which
SAP's REST messaging API needs for a message to stay in the queue until it is acknowledged; a message
that is not acknowledged is delivered again. With `autoAcknowledge: true` the call is destructive and
needs the destructive scope.

## Extended by ADR 0013

Since [ADR 0013](0013-tool-visibility-and-payload-access.md) the classification also decides which
tools and actions a caller is offered, and calls that return business payloads need
`MCP_ALLOW_PAYLOAD_ACCESS=true`. With the default tool list a call to an action outside the caller's
rights is answered by the protocol layer, and `[FORBIDDEN_BY_PROFILE]` and `[INSUFFICIENT_SCOPE]`
are returned for calls that reach the pipeline (`MCP_TOOL_VISIBILITY=all`, or a request whose token
has fewer scopes than the one its session was opened with).

## Consequences

Clients that honour annotations can ask for confirmation. The tool catalogue gains `annotations`
(additive). Read-only deployments are now possible without forking the server.
