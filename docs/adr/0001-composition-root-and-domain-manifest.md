# ADR 0001 — Composition root, domain manifest and dependency injection

- Status: Accepted
- Findings: A1, A4, A5, A6, SC2, SC3, N2, N7

## Context

The six domains were listed in four places (`config/env.ts`, `core/registry.ts`, `core/export.ts`,
`core/apiClient.ts`). Each domain module kept a module-level `activeClient` singleton that it
created lazily from `process.env`, so `createServer({ config })` registered domains from one
configuration while the clients silently read another (N2), and every session shared hidden
state. `src/app.ts` created a server through top-level `await`; the HTTP entry points started
listening on import; `config/env.ts` loaded `.env` and memoized the configuration at module scope.

## Decision

1. **Domain manifest** (`src/core/domains.ts`) is the single list of domains. Each entry holds the
   domain key, display name, configuration key, environment prefix, authentication kind, CSRF
   settings and a module loader. Configuration parsing, registration, the export tool and the
   client factory all derive from it.
2. **Composition root**: `createRuntime(config)` (`src/runtime.ts`) builds the process-level
   objects once — structured logger, metrics registry, and one `DomainRuntime` (API client,
   circuit breaker, bulkhead, token and CSRF state) per configured domain. `createServer()` builds a
   per-session `McpServer` from a runtime. Entry points own the runtime; nothing is created on import.
3. **Explicit dependency injection**: tools receive a `ToolContext` whose `client` is a
   request-scoped view of the domain client (cancellation signal, correlation headers). Domain
   modules hold no mutable module state; tests inject fakes through the context.
4. **Tool pipeline**: tools are declared with `defineTool()` and registered through one pipeline
   that applies authorization, deadline and cancellation, redaction, metrics, logging, audit and
   error mapping (see ADR 0003, 0005–0008).
5. The HTTP client is split into cohesive units under `src/core/http/` (URL building, auth
   providers, CSRF manager, transport with deadlines and limits, resilience, OData codec).

## Alternatives considered

- *Keep the singletons and add a reset hook for tests* — hides state, keeps N2, rejected.
- *A DI container library* — unnecessary for one composition root and ~10 injectable objects.
- *Static `import` of all domains* — would load all six modules even when one is configured; the
  manifest keeps lazy loading.

## Consequences

- Adding a domain touches the manifest plus the new domain folder.
- The `server` singleton export of `src/app.ts` is removed (breaking for deep importers only).
- One shared client per domain and process remains intentional (one SAP tenant per process); see
  ADR 0011 for per-user identity.
