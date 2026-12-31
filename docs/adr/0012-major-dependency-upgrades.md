# ADR 0012 — Zod 4, MCP SDK 2 and MCP 2026-07-28

- Status: **accepted and implemented**. Zod 4.6.7 through the `zod/v3` API (2.0.0); Zod 4 API and
  MCP SDK 2 with MCP 2026-07-28 (owner decision of 2026-12-19: "Move to MCP 2026-07-28"). What it says
  about STDIO ended with 4.0.0 ([ADR 0025](0025-streamable-http-only.md))
- Findings: N10 (production dependency advisories; Zod's fix requires a major upgrade)

## Context

- `main` depended on `zod` ^3.24 (3.25.76 installed), affected by
  [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (high). The first
  patched version is 4.6.6; there is no patched 3.x release, so the fix is a major upgrade.
- The tool input schemas are the public contract: clients receive their JSON Schema conversion in
  `tools/list`, and the Phase 0 golden snapshot freezes it.
- The MCP SDK publishes two lines: `@modelcontextprotocol/sdk` 1.x, whose latest protocol revision
  is 2025-11-25, and the split version 2 packages (`@modelcontextprotocol/server`, `/node`,
  `/express`, `/client`), which implement MCP 2026-07-28 and still serve the earlier revisions.
- MCP 2026-07-28 removes the `initialize` handshake and sessions: every request carries the
  protocol revision, the client's name and its capabilities in `_meta`, the `Mcp-Method` and
  `Mcp-Name` HTTP headers repeat the method and the tool, resource or prompt name of the body, and
  `server/discover` replaces the handshake for clients that want the server's capabilities first.

## Spikes (compatibility reports)

### 2.0.0 (2026-11)

| Variant | Type check | Tests | Published schemas |
|---|---|---|---|
| Zod 4.6.7, code unchanged except imports from `zod/v3` | 0 errors | 387/387 | identical to the Phase 0 golden for all 46 tools |
| Zod 4.6.7 with the v4 API (`zod`) | 39 errors | 2 files fail | all 46 input schemas differ: `additionalProperties: false` disappears and property order changes; 3 outbound-request cases change |
| MCP SDK 2 (2.4.0) | not attempted | — | — |

SDK 2.4.0 implemented the same protocol revision as 1.32, so the port was deferred until version 2
implemented 2026-07-28.

### MCP SDK 2 with MCP 2026-07-28 (2026-12-19)

Run in a copy of the repository outside the working tree, with `@modelcontextprotocol/server`
2.6.0, `/node` 2.1.3, `/express` 2.0.3, `/client` 2.6.0 and Zod 4.6.7, on Node.js 22.23.4.

| Step | Result |
|---|---|
| Zod 4 API (`zod` instead of `zod/v3`) | 41 type errors of four kinds: `z.record()` needs a key schema (13), `.default({})` on an object with defaulted fields becomes `.prefault({})` (3), prompt argument types (23), tool shape types and `_def` internals (2). All resolved without changing a schema's meaning. |
| SDK packages swapped | After the import changes, 11 further type errors (handler context instead of `extra`, OAuth error classes, client call signatures). All resolved. |
| First full test run | 537 of 635 pass. 80 failures had one cause (tests call a registered handler directly without a request). |
| After the port | 635 of 635 existing tests pass, with the adaptations listed under "Test changes". With the new tests: 660 pass, 1 skipped; coverage 92.6 % statements, 87.0 % branches, 90.8 % functions, 93.4 % lines. |
| Published input schemas, SDK default conversion | differ for every tool: `additionalProperties: false` missing (47), safe-integer `maximum`/`minimum` added (30), `propertyNames` added to free-form objects (14), `payload` of `sap_em_publish_message` listed as required. |
| Published input schemas, with `src/core/schema.ts` | equal to the Phase 0 golden, keyword for keyword, for all 46 tools of that snapshot. Two differences remain, both declared in `tests/characterization/normalize.ts`: `$schema` names JSON Schema 2020-12 instead of draft-07, and the `execution: { taskSupport: "forbidden" }` field SDK 1 added to every tool is gone. |
| Outbound SAP requests | all 400+ recorded cases equal the Phase 0 golden. |
| Load test (`scripts/perf/load-test.ts`, 16 clients, 2 vCPU) | within every budget in both eras; see [performance.md](../performance.md). |
| Production dependency closure | 96 packages, 31.3 MiB → 79 packages, 30.5 MiB; `npm audit --omit=dev`: 0 vulnerabilities. The SDK's licence is Apache-2.0 from version 2 (MIT before). |

The report is green: no tool name, parameter, description or response envelope changes.

## Decision

1. Use the MCP SDK 2 packages and the Zod 4 API.
2. **Serve both protocol eras from one endpoint.** A client decides by how it opens:
   - MCP 2026-07-28: each HTTP request is served by its own server instance, built for the caller
     of that request (`src/transports/http/modern.ts`). There is no session, so any replica answers
     any request; this is what [ADR 0004](0004-scale-out-and-session-model.md) asked for.
   - MCP 2025-11-25 and earlier (`initialize`): served as before, with sessions, or without them
     when `MCP_STATELESS=true`.
   - STDIO: the opening message of the client selects the era for the connection.
3. **`MCP_LEGACY_PROTOCOL=reject`** turns the earlier revisions off: such a client gets the
   unsupported-protocol-version error that names 2026-07-28, and no session is ever created. The
   default is `serve`, because clients and gateways move at their own pace (Azure API Management,
   for example, documents 2025-06-18 as its minimum and says nothing about 2026-07-28).
4. **Published input schemas stay as they are.** `src/core/schema.ts` generates them from the Zod
   declarations: closed objects, only the declared integer bounds, no key constraint on free-form
   objects. Calls are validated by Zod as before; an unknown argument is dropped, not rejected.
5. **The SDK's diagnostics go to the structured log.** The SDK writes them to `console` by
   default, and `console.debug` is stdout, which carries only MCP frames on STDIO. Every server
   instance and the HTTP handler get a sink that writes `sdk.diagnostic` records to stderr.
6. Results of 2026-07-28 that a client or gateway may cache (`tools/list`, `server/discover`, …)
   keep the SDK's default `cacheScope: "private"` and `ttlMs: 0`: the tool list depends on the
   caller ([ADR 0013](0013-tool-visibility-and-payload-access.md)), so it must not be shared.

## What clients can observe

- A client of MCP 2026-07-28 can connect. Nothing changes for a client of an earlier revision,
  except the three points below.
- `tools/list`: `inputSchema.$schema` is `https://json-schema.org/draft/2020-12/schema`, and tools
  no longer carry `execution: { taskSupport: "forbidden" }`. Its absence means the same.
- A call to a tool that is not offered to the caller is answered with the JSON-RPC error `-32602`
  ("Tool … not found"), as the MCP specification asks, instead of a result with `isError: true`.
  A call with an action that is not offered is still an error result.
- STDIO: the `server.connected` log notification is sent when the client's first message
  arrives, not at process start, and only to clients of the earlier revisions (MCP logging is
  deprecated in 2026-07-28).

## Test changes

No test was removed or weakened. Adaptations to the SDK: handler and prompt internals renamed by the
SDK (`callback` → `handler`, now asynchronous); OAuth errors are `OAuthError` with a code instead
of one class per code (the tests assert class and code); tests that called a tool the server does
not offer accept the protocol error and still assert that no SAP request was made and that the
attempt is audited (`tests/support/refused.ts`); the catalogue test compares schemas keyword for
keyword instead of by serialized text, because key order carries no meaning in JSON Schema.

## Alternatives considered

- **Stay on SDK 1.x**: no MCP 2026-07-28, and `zod/v3` receives no new features.
- **Serve 2026-07-28 only**: breaks every client and gateway that has not moved. Offered as
  `MCP_LEGACY_PROTOCOL=reject`; recommended as the default of a later major version.
- **Let the SDK serve the earlier revisions statelessly for everyone** (its default): removes
  session quotas, idle eviction and the session-bound event stream that existing deployments rely
  on. Available as `MCP_STATELESS=true`.
- **Accept the SDK's schema conversion**: changes all published schemas and lets a tool list say
  that unknown arguments are welcome.

## Consequences

- A request of 2026-07-28 costs more CPU than a call in an open session, because the server for it
  is built per request (measured: 6.6 ms instead of 2.8 ms per call, including load generator and
  stub). Throughput per instance is lower for such clients; instances scale out without affinity.
- Session limits (`MCP_MAX_SESSIONS`, per-client quota, idle timeout) do not apply to 2026-07-28
  requests; the request rate limit, authentication, scopes, tool visibility, audit and the SAP
  rate limit do. `MCP_MAX_SESSIONS` also bounds the open `subscriptions/listen` streams.
- `src/core/schema.ts` relies on Zod's `toJSONSchema` override hook; a Zod upgrade that changes the
  generated schemas fails `tests/core/schema.test.ts` and the catalogue golden.
- The request-middleware API of the SDK (`Protocol.use`) is marked experimental and is not used.

## Not verified

Run against the client of the same SDK, in memory, over HTTP and over STDIO, and since 3.1.0 against
the official Python SDK (`tests/python/`), over HTTP with a bearer token and over STDIO, at MCP
2026-07-28 and 2025-11-25. Not run against a gateway that speaks 2026-07-28 (Azure API Management,
SAP's MCP gateway).
