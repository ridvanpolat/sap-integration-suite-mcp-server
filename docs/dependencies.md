# Dependency decision log

Every runtime and development dependency with its purpose, licence and the decision behind it. A new
dependency needs an entry here and must beat the simpler option (CONTRIBUTING.md);
`tests/regression/dependency-log.test.ts` fails when a dependency has no entry or an entry has no
dependency.

Versions are not repeated here, because they change with every dependency update: `package.json`
holds the ranges, `package-lock.json` the installed versions, and `npm outdated` lists what is
behind. Sizes are each package's own installed size at the 2.0.0 release (2026-12-01).

## Policy

- Installs use the lockfile (`npm ci`); Dependabot proposes weekly updates (minor and patch
  grouped, majors one by one, no majors of the Node.js typings, the base image and OpenTelemetry).
  CI blocks high advisories in production dependencies
  (`npm audit --omit=dev --audit-level=high`) and runs dependency review on pull requests.
- Ranges: caret by default. `@opentelemetry/api` uses a tilde range on purpose: the server's API
  minor version is the minimum an operator's preloaded SDK must provide (operations runbook §6),
  so it moves only deliberately. `@vitest/coverage-v8` is pinned exactly because it must equal the
  Vitest version.
- Major upgrades of the MCP SDK, Zod, Express, Vitest, TypeScript or the Node.js floor need a spike
  with a green compatibility report first (ADR 0009, ADR 0012).

## Summary of the hardening work (2.0.0)

| Measure | Before (`c7504ed`) | 2.0.0 |
|---|---|---|
| Direct runtime dependencies | 6 | 7 (+`jose`, +`@opentelemetry/api`, −`yaml`) |
| Production closure (`npm ci --omit=dev`) | 97 packages, 26.9 MiB | 97 packages, 31.5 MiB |
| Production advisories | 5 (2 high: body-parser, zod; 3 moderate: fast-uri, ip-address, qs) | 0 |
| Licences in the production closure | — | MIT 85, ISC 7, BSD-2-Clause 2, BSD-3-Clause 2, Apache-2.0 1 |

`jose` was already in the production closure through the MCP SDK; declaring it adds no package.
The size increase comes from Zod 4 (+3.1 MiB) and `@opentelemetry/api` (+2.8 MiB: three module
builds), minus `yaml` (−1.3 MiB).

## Runtime dependencies

| Package | Licence | Own size | Purpose and decision |
|---|---|---|---|
| `@modelcontextprotocol/server` | Apache-2.0 | 8.6 MiB | MCP protocol for MCP 2026-07-28 and the earlier revisions, the per-request HTTP handler, the STDIO entry and bearer-token checks. Replaces `@modelcontextprotocol/sdk` 1.x, which does not implement 2026-07-28 (ADR 0012). |
| `@modelcontextprotocol/node` | Apache-2.0 | 0.2 MiB | Node.js binding of the SDK's HTTP transport: the session transport for clients of the earlier revisions and the adapter between Express requests and the SDK's web-standard handler. Part of the SDK, split out by its authors; writing the adapter by hand was rejected. |
| `@modelcontextprotocol/express` | Apache-2.0 | 0.1 MiB | The SDK's Express middleware for bearer authentication (401 and 403 challenges of RFC 6750 and RFC 9728) and Host header validation. Part of the SDK, split out by its authors; both were in `@modelcontextprotocol/sdk` 1.x. |
| `zod` | MIT | 8.2 MiB | Tool input and configuration schemas. Upgraded from 3.25 to fix GHSA-mrhx-c7xc-m3w5 (high). Since the move to the MCP SDK 2 the code uses the Zod 4 API (the SDK no longer accepts `zod/v3` schemas); `src/core/schema.ts` keeps the published input schemas unchanged (ADR 0012). |
| `express` | MIT | 0.1 MiB | HTTP transport. body-parser advisory fixed through the lockfile. |
| `cors` | MIT | 36 KiB | CORS headers for allowlisted origins only. |
| `jose` | MIT | 0.5 MiB | JWT signature, issuer, audience and expiry validation with remote JWKS for inbound bearer tokens (ADR 0002). Zero dependencies, maintained, already in the tree via the SDK; loaded lazily so STDIO start-up does not pay for it. Hand-written JWT validation was rejected. |
| `@opentelemetry/api` | Apache-2.0 | 2.8 MiB | Tracing API only; a no-op unless an operator preloads an SDK (ADR 0006). The SDK itself is not a runtime dependency. |

The move to the MCP SDK 2 took the production closure from 96 packages and 31.3 MiB to 79 packages
and 30.5 MiB (measured on 2026-12-19): `@modelcontextprotocol/sdk` and 19 packages only it needed
(among them `ajv`, `zod-to-json-schema`, `express-rate-limit`, `cross-spawn`, `eventsource`) left,
the three SDK packages above and their shared `@modelcontextprotocol/core` came in. The SDK's
licence changed from MIT to Apache-2.0 with version 2; the closure is now MIT 69, Apache-2.0 5,
ISC 4, BSD-3-Clause 1.

Removed from runtime: `yaml` (2.0.0; not used by the server, now a development dependency) and
`dotenv` (2.1.0; `src/config/env-file.ts` reads `.env` with Node.js's built-in `util.parseEnv`,
which read dotenv's syntax the same way on Node.js 22, 24 and 26 except `KEY: value` lines and
`\"` in double-quoted values, see CHANGELOG).

### Considered and not added

| Candidate | Reason |
|---|---|
| `prom-client` | The needed subset (counters, gauges, histograms, text exposition) is about 160 lines without dependencies (ADR 0006). |
| `pino` / `winston` | One JSON line per event on stderr with redaction is about 120 lines; a logger dependency adds transports the server does not need. |
| `undici` (direct) | Node's built-in `fetch` already pools and keeps connections alive; the domain bulkhead bounds concurrency (performance.md). |
| `express-rate-limit`, `helmet` | The rate limiter is a small fixed-window counter per client; the server returns JSON-RPC only, so browser security headers have no effect. |
| `@opentelemetry/sdk-node` at runtime | Exporter choice belongs to the operator; preloading keeps the image small and vendor-neutral. |
| Redis or another session store | Adds infrastructure; see ADR 0004. |

## Development dependencies

| Package | Licence | Own size | Purpose |
|---|---|---|---|
| `@typescript/native` | Apache-2.0 | 5.2 MiB, plus 30 MiB for the platform binary | Compiler: an alias of `typescript` 7, the native compiler. Its `tsc` type-checks the sources and tests and builds `dist/`, with output identical to TypeScript 5.9's ([ADR 0014](adr/0014-typescript-7.md)). npm installs one statically linked binary for the platform (`@typescript/typescript-<platform>`), which also runs in the Alpine build stage. |
| `typescript` | Apache-2.0 | 24 MiB | An alias of `@typescript/typescript6`: the TypeScript 6 compiler API, which typescript-eslint loads under the name `typescript`. TypeScript 7 has no compatible API yet; this is the setup Microsoft recommends for such tools. Nothing is compiled with it. |
| `tsx` | MIT | 0.5 MiB | Runs TypeScript entry points in development and in subprocess tests. |
| `vitest` | MIT | 2.9 MiB | Test runner. |
| `@vitest/coverage-v8` | MIT | 68 KiB | Coverage gate; missing on `main`, so coverage could not run. Exact pin, moves together with Vitest. |
| `@modelcontextprotocol/client` | Apache-2.0 | 8.1 MiB | MCP client of the SDK, used by the tests, the tool reference generator and the load test to talk to the server in memory and over HTTP, in both protocol eras. It was part of `@modelcontextprotocol/sdk` 1.x. |
| `msw` | MIT | 5.1 MiB | HTTP mocking in domain tests. Since 3.x it intercepts at the socket level; every server refuses unmatched requests with `onUnhandledFrame: "error"` (`tests/support/msw.ts`), and the network guard lets an intercepted socket connect only to loopback. |
| `fast-check` | MIT | 0.5 MiB | Property tests for OData encoding, URL joining and Markdown tables (S2 family). Since 5.x `fc.assert` is asynchronous: without `await` a failing property goes unnoticed by its test, so the lint rule `no-floating-promises` applies to tests too. |
| `eslint` | MIT | 3.8 MiB | Linting, including the rules that forbid `console` in `src/` and raw OData interpolation. |
| `@eslint/js` | MIT | 48 KiB | ESLint recommended rules. |
| `typescript-eslint` | MIT | 84 KiB | Type-aware lint rules. |
| `eslint-config-prettier` | MIT | 96 KiB | Turns off rules that conflict with Prettier. |
| `prettier` | MIT | 9.6 MiB | Formatting gate. |
| `@opentelemetry/sdk-trace-base` | Apache-2.0 | 0.3 MiB | In-memory span export in tests. The package is superseded by `@opentelemetry/sdk-trace` in 3.x; move the tests when the 3.x line's API requirement fits (follow-up). |
| `@opentelemetry/core` | Apache-2.0 | 1.6 MiB | W3C trace-context propagator in tests. |
| `@opentelemetry/context-async-hooks` | Apache-2.0 | 0.1 MiB | Context manager in tests. |
| `@types/node` | MIT | 2.7 MiB | Node typings, kept at the supported line (Node 24) so newer APIs are not used by accident. |
| `@types/express`, `@types/cors` | MIT | 44 KiB | Typings. |
| `yaml` | ISC | 1.3 MiB | Reads the workflows, the Dependabot configuration and the examples in `deploy/` in regression tests. |

Removed from development: `openapi-typescript`, `swagger2openapi` and `@types/swagger2openapi`,
together with the generator script and `src/generated/` they produced (ADR 0010). Nothing imported
the generated types, and `openapi-typescript` does not accept TypeScript 7.

## Python packages of one test

`tests/python/requirements.txt`, which `pip-compile` makes from `requirements.in`, holds the official
Python SDK `mcp` (MIT) and the 27 packages it needs, in exact versions with their hashes. The CI job
"Python client" installs them, wheels only, to call the built server with an SDK that shares no code
with it. Nothing of them is part of the npm package or the image. Their licences are MIT, MIT-0,
BSD-3-Clause, Apache-2.0 and PSF-2.0, and PyPI listed no advisory for any of them on 2026-12-24.
Dependabot proposes updates once a release is 7 days old.

## The Collector of one example

`deploy/opentelemetry-collector/compose.yaml` names the image of the OpenTelemetry Collector (contrib
distribution, Apache-2.0) by version and digest. The CI job "Collector example" runs it. It is neither part
of the npm package nor of this server's image. Version 0.167.0 was released on 2026-12-11 and holds the fixes for
every advisory that the project had published by 2026-12-24. Dependabot proposes updates once a release is
7 days old.

## Accepted advisories

None. An advisory that is accepted instead of fixed is recorded here with the reason, an owner and
a review date. The moderate `minimatch` advisory accepted for the development tree at 2.0.0
(GHSA-g3hv-75wg-m249) was fixed by the dependency updates of 2026-12-18.

## Tools run with `npx` (not dependencies)

`knip` (unused files and dependencies) and `madge` (import cycles) were run ad hoc during the
review and are not part of the gate. The workflows have not been checked with `actionlint`.
