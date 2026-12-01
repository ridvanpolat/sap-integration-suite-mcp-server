# Dependency decision log

Every runtime and development dependency with its purpose, licence, maintenance status, size and
advisories. A new dependency needs an entry here and must beat the simpler option (CONTRIBUTING.md).
Sizes are the package's own installed size. "Latest" is the newest stable version and its publish
date on npm as of 2026-12-01. Advisories come from `npm audit`.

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

## Summary (before and after the hardening work)

| Measure | Before (`c7504ed`) | Now |
|---|---|---|
| Direct runtime dependencies | 6 | 7 (+`jose`, +`@opentelemetry/api`, −`yaml`) |
| Production closure (`npm ci --omit=dev`) | 97 packages, 26.9 MiB | 97 packages, 31.5 MiB |
| Production advisories | 5 (2 high: body-parser, zod; 3 moderate: fast-uri, ip-address, qs) | 0 |
| Development-tree advisories | — | 9 moderate entries, one advisory (see below) |
| Licences in the production closure | — | MIT 85, ISC 7, BSD-2-Clause 2, BSD-3-Clause 2, Apache-2.0 1 |

`jose` was already in the production closure through the MCP SDK; declaring it adds no package.
The size increase comes from Zod 4 (+3.1 MiB) and `@opentelemetry/api` (+2.8 MiB: three module
builds), minus `yaml` (−1.3 MiB).

## Runtime dependencies

| Package | Range (installed) | Licence | Own size | Latest (published) | Purpose and decision |
|---|---|---|---|---|---|
| `@modelcontextprotocol/sdk` | ^1.32.2 (1.32.2) | MIT | 6.2 MiB | 1.32.2 (2026-10-23) | MCP protocol, transports, bearer-auth middleware, Host validation. Floor raised from ^1.12.1 to the version the code is tested with. v2 deferred (ADR 0012). |
| `zod` | ^4.6.7 (4.6.7) | MIT | 8.2 MiB | 4.6.7 (2026-10-12) | Tool input and configuration schemas. Upgraded from 3.25 to fix GHSA-mrhx-c7xc-m3w5 (high); the code imports `zod/v3`, so published schemas are unchanged (ADR 0012). |
| `express` | ^5.3.0 (5.3.0) | MIT | 0.1 MiB | 5.3.0 (2026-10-09) | HTTP transport. body-parser advisory fixed through the lockfile. |
| `cors` | ^2.8.6 (2.8.6) | MIT | 36 KiB | 2.8.6 (2026-01-22) | CORS headers for allowlisted origins only. |
| `dotenv` | ^16.4.7 (16.6.1) | BSD-2-Clause | 0.1 MiB | 18.0.10 (2026-11-09) | `.env` loading for the entry points, called through `src/config/env-file.ts`, which keeps dotenv's stdout diagnostics off (they corrupted STDIO, see CHANGELOG). 18.0.10 still exports `configDotenv` with these options; upgrade through Dependabot with the regression tests in place. Node's `process.loadEnvFile()` is an alternative that removes the dependency, but its parser differs in edge cases; not worth the behaviour risk now. |
| `jose` | ^6.2.17 (6.2.17) | MIT | 0.5 MiB | 6.2.19 (2026-11-30) | JWT signature, issuer, audience and expiry validation with remote JWKS for inbound bearer tokens (ADR 0002). Zero dependencies, maintained, already in the tree via the SDK; loaded lazily so STDIO start-up does not pay for it. Hand-written JWT validation was rejected. |
| `@opentelemetry/api` | ~1.9.1 (1.9.1) | Apache-2.0 | 2.8 MiB | 1.10.0 (2026-10-20) | Tracing API only; a no-op unless an operator preloads an SDK (ADR 0006). The SDK itself is not a runtime dependency. |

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

| Package | Range (installed) | Licence | Own size | Latest (published) | Purpose |
|---|---|---|---|---|---|
| `typescript` | ^5.8.3 (5.9.3) | Apache-2.0 | 22.9 MiB | 7.0.2 (2026-07-08) | Compiler. Major 7 needs a spike, including typescript-eslint support, before adoption. |
| `tsx` | ^4.19.3 (4.23.15) | MIT | 0.5 MiB | 4.23.15 (2026-09-20) | Runs TypeScript entry points in development and in subprocess tests. |
| `vitest` | ^5.0.3 (5.0.3) | MIT | 2.9 MiB | 5.1.2 (2026-11-25) | Test runner. |
| `@vitest/coverage-v8` | 5.0.3 | MIT | 68 KiB | 5.1.2 (2026-11-25) | Coverage gate; missing on `main`, so coverage could not run. Exact pin, moves together with Vitest. |
| `msw` | ^2.7.3 (2.15.0) | MIT | 7.7 MiB | 3.0.8 (2026-11-26) | HTTP mocking in domain tests. Major 3 via Dependabot when convenient. |
| `fast-check` | ^4.10.2 (4.10.2) | MIT | 1.5 MiB | 4.11.0 (2026-11-21) | Property tests for OData encoding and URL joining (S2 family). |
| `eslint` | ^10.14.0 (10.14.0) | MIT | 3.8 MiB | 10.16.0 (2026-11-27) | Linting, including the rules that forbid `console` in `src/` and raw OData interpolation. |
| `@eslint/js` | ^10.0.1 (10.0.1) | MIT | 48 KiB | 10.0.1 (2026-02-06) | ESLint recommended rules. |
| `typescript-eslint` | ^8.72.2 (8.72.2) | MIT | 84 KiB | 8.74.0 (2026-11-23) | Type-aware lint rules. |
| `eslint-config-prettier` | ^10.1.8 (10.1.8) | MIT | 96 KiB | 10.1.9 (2026-11-27) | Turns off rules that conflict with Prettier. |
| `prettier` | ^3.9.10 (3.9.10) | MIT | 9.6 MiB | 3.10.1 (2026-11-12) | Formatting gate. |
| `@opentelemetry/sdk-trace-base` | ~2.12.1 (2.12.1) | Apache-2.0 | 0.3 MiB | 2.12.1 (2026-11-09) | In-memory span export in tests. The package is superseded by `@opentelemetry/sdk-trace` in 3.x; move the tests when the 3.x line's API requirement fits (follow-up). |
| `@opentelemetry/core` | ~2.12.1 (2.12.1) | Apache-2.0 | 1.6 MiB | 3.1.1 (2026-11-09) | W3C trace-context propagator in tests. |
| `@opentelemetry/context-async-hooks` | ~2.12.1 (2.12.1) | Apache-2.0 | 0.1 MiB | 3.1.1 (2026-11-09) | Context manager in tests. |
| `@types/node` | ^24.19.4 (24.19.4) | MIT | 2.7 MiB | 26.6.11 (2026-11-26) | Node typings, kept at the supported line (Node 24) so newer APIs are not used by accident. |
| `@types/express`, `@types/cors` | ^5.0.6, ^2.8.19 | MIT | 44 KiB | 5.0.6 (2025-12-01), 2.8.19 (2025-06-07) | Typings. |
| `yaml` | ^2.9.1 (2.9.1) | ISC | 1.3 MiB | 2.9.1 (2026-09-11) | Generator script only (`npm run generate`). |
| `openapi-typescript` | ^7.6.1 (7.13.0) | MIT | 1.1 MiB | 7.13.0 (2026-02-11) | Generator script only. |
| `swagger2openapi`, `@types/swagger2openapi` | ^7.0.8, ^7.0.4 | BSD-3-Clause, MIT | 0.2 MiB | 7.0.8 (2021-07-07) | Generator script only. Last published in 2021; goes away with the generator (ADR 0010). |

### Development-tree advisory (accepted)

[GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249) (moderate, published
2026-10-30): denial of service in `minimatch` < 11.0.1 through crafted glob patterns. It reaches the
tree through `eslint` 10.14 and `typescript-eslint` 8.72, which depend on `minimatch` ^10; npm's
only suggested fix is a downgrade to older majors. The linters only match the repository's own
glob patterns, never untrusted input, and nothing ships to production. **Accepted** until ESLint
and typescript-eslint release versions on `minimatch` 11; Dependabot will propose them.
Owner: maintainer; review when either releases.

## Tools run with `npx` (not dependencies)

`knip` (unused files and dependencies) and `madge` (import cycles) were run ad hoc during the
review and are not part of the gate. The workflows have not been checked with `actionlint`.
