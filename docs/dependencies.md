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
| `@modelcontextprotocol/sdk` | MIT | 6.2 MiB | MCP protocol, transports, bearer-auth middleware, Host validation. Floor raised from ^1.12.1 to the version the code is tested with. v2 deferred (ADR 0012). |
| `zod` | MIT | 8.2 MiB | Tool input and configuration schemas. Upgraded from 3.25 to fix GHSA-mrhx-c7xc-m3w5 (high); the code imports `zod/v3`, so published schemas are unchanged (ADR 0012). |
| `express` | MIT | 0.1 MiB | HTTP transport. body-parser advisory fixed through the lockfile. |
| `cors` | MIT | 36 KiB | CORS headers for allowlisted origins only. |
| `dotenv` | BSD-2-Clause | 0.1 MiB | `.env` loading for the entry points, called through `src/config/env-file.ts`, which keeps dotenv's stdout diagnostics off (they corrupted STDIO, see CHANGELOG). 18.0.10 still exports `configDotenv` with these options; upgrade through Dependabot with the regression tests in place. Node's `process.loadEnvFile()` is an alternative that removes the dependency, but its parser differs in edge cases; not worth the behaviour risk now. |
| `jose` | MIT | 0.5 MiB | JWT signature, issuer, audience and expiry validation with remote JWKS for inbound bearer tokens (ADR 0002). Zero dependencies, maintained, already in the tree via the SDK; loaded lazily so STDIO start-up does not pay for it. Hand-written JWT validation was rejected. |
| `@opentelemetry/api` | Apache-2.0 | 2.8 MiB | Tracing API only; a no-op unless an operator preloads an SDK (ADR 0006). The SDK itself is not a runtime dependency. |

Removed from runtime: `yaml` (used only by the generator script, now a development dependency).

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
| `typescript` | Apache-2.0 | 22.9 MiB | Compiler. Major 7 needs a spike, including typescript-eslint support, before adoption. |
| `tsx` | MIT | 0.5 MiB | Runs TypeScript entry points in development and in subprocess tests. |
| `vitest` | MIT | 2.9 MiB | Test runner. |
| `@vitest/coverage-v8` | MIT | 68 KiB | Coverage gate; missing on `main`, so coverage could not run. Exact pin, moves together with Vitest. |
| `msw` | MIT | 7.7 MiB | HTTP mocking in domain tests. Major 3 via Dependabot when convenient. |
| `fast-check` | MIT | 1.5 MiB | Property tests for OData encoding and URL joining (S2 family). |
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
| `yaml` | ISC | 1.3 MiB | Generator script only (`npm run generate`). |
| `openapi-typescript` | MIT | 1.1 MiB | Generator script only. |
| `swagger2openapi`, `@types/swagger2openapi` | BSD-3-Clause, MIT | 0.2 MiB | Generator script only. Last published in 2021; goes away with the generator (ADR 0010). |

## Accepted advisories

None. An advisory that is accepted instead of fixed is recorded here with the reason, an owner and
a review date. The moderate `minimatch` advisory accepted for the development tree at 2.0.0
(GHSA-g3hv-75wg-m249) was fixed by the dependency updates of 2026-12-18.

## Tools run with `npx` (not dependencies)

`knip` (unused files and dependencies) and `madge` (import cycles) were run ad hoc during the
review and are not part of the gate. The workflows have not been checked with `actionlint`.
