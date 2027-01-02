# Architecture Decision Records

Each record states the context, the decision, the alternatives considered and the consequences.
Records marked **Proposed** are owner decisions that were not implemented beyond the recommended,
reversible groundwork. Identifiers such as S1, R6 or N4 are findings of the 2026-11 review; the
fixes are described in the [CHANGELOG](../../CHANGELOG.md).

| ADR | Title | Status |
|---|---|---|
| [0001](0001-composition-root-and-domain-manifest.md) | Composition root, domain manifest and dependency injection | Accepted |
| [0002](0002-inbound-authentication-http.md) | Fail-closed bearer authentication for HTTP transports | Accepted (issuer choice: owner) |
| [0003](0003-tool-access-classification.md) | Tool access classification, annotations and read-only profile | Accepted |
| [0004](0004-scale-out-and-session-model.md) | Scale-out model and session store | Accepted: stateless HTTP opt-in since 2.1.0 |
| [0005](0005-upstream-resilience.md) | Upstream resilience policy | Accepted |
| [0006](0006-observability.md) | Structured logs, metrics and tracing | Accepted |
| [0007](0007-error-model.md) | Error model with stable codes | Accepted |
| [0008](0008-output-redaction.md) | Redaction policy for model-facing output | Accepted |
| [0009](0009-node-lts-policy.md) | Node.js LTS policy | Accepted after spike: Node.js 24 everywhere since 2.0.0 |
| [0010](0010-generated-code-and-sse.md) | Generated types and the SSE transport | Accepted: SSE removed in 2.0.0, generated types and generator deleted |
| [0011](0011-per-user-identity-toward-sap.md) | Per-user or per-tenant identity toward SAP | Accepted: one technical identity per SAP service and deployment |
| [0012](0012-major-dependency-upgrades.md) | Zod 4, MCP SDK 2 and MCP 2026-07-28 | Accepted: Zod 4 API, SDK 2, both protocol eras on one endpoint |
| [0013](0013-tool-visibility-and-payload-access.md) | Tool visibility, payload access and diagnostic tools | Accepted |
| [0014](0014-typescript-7.md) | TypeScript 7, with the TypeScript 6 API for linting | Accepted after spike: identical build output |
| [0015](0015-published-requests-only.md) | Published requests only | Accepted |
| [0016](0016-structured-results.md) | Structured results | Accepted |
| [0017](0017-agent-audit-records.md) | One audit record for every agent call | Accepted |
| [0018](0018-moving-and-retrying-jms-messages.md) | Moving and retrying JMS messages | Accepted: both stay `write` |
| [0019](0019-describing-an-integration-flow.md) | Describing an integration flow, and a hash of its content | Accepted |
| [0020](0020-certificates-and-secret-files.md) | Client certificates, and secrets that change while the server runs | Accepted |
| [0021](0021-changes-with-approval.md) | Changes with a person's approval | Accepted |
| [0022](0022-reading-the-content-of-artifacts.md) | Reading the content of artifacts | Accepted |
| [0023](0023-changing-the-content-of-artifacts.md) | Changing the content of artifacts | Accepted: in no release yet |
| [0024](0024-checking-and-handing-over.md) | Checking an artifact, and what a deployment leaves behind | Accepted |
| [0025](0025-streamable-http-only.md) | Streamable HTTP is the only transport | Accepted: STDIO removed in 4.0.0 |
| [0026](0026-listing-ended-messages.md) | A list of the messages that ended | Accepted: off by default |
| [0027](0027-messages-of-one-interface.md) | The messages of one interface | Accepted |
| [0028](0028-reading-an-integration-flow-from-a-file.md) | Reading an integration flow from a file | Accepted |
| [0029](0029-codes-in-error-fingerprints.md) | Codes stay in the fingerprint of an error | Accepted |
