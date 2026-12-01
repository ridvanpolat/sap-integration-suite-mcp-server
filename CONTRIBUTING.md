# Contributing

## Setup

```bash
npm ci
npm run verify   # lint, type checks, formatting, tests with coverage gates, build
```

Node.js 22, 24 or 26. Tests never touch the network: `tests/setup/no-network.ts` fails any test that
opens a connection to a non-loopback host. Stub SAP with MSW, the harness's `fetch` stub
(`tests/characterization/harness.ts`) or the local stub server (`tests/support/stub-sap.ts`).

## Verification gate

Every change must pass the same gate CI runs:

```bash
npm ci
npm run lint                         # tsc --noEmit + ESLint (type-aware)
npm run typecheck:test               # tests and scripts
npm run format:check                 # Prettier
npx vitest run --coverage            # coverage thresholds are a ratchet: raise, never lower
npm run build
npm audit --omit=dev --audit-level=high
npm pack --dry-run                   # only dist/**/*.js and the listed documents
```

Never skip, delete or weaken a test, lower a coverage threshold or disable a lint rule to get
green. If a test encodes behaviour you change on purpose, change the assertion to the new
contract in the same commit and explain why in the commit message.

## Rules for code

- **stdout belongs to MCP.** No `console.*` in `src/` (ESLint enforces it). Log through the
  structured logger (`src/core/logger.ts`); never log tokens, cookies, authorization headers,
  secrets or payloads at info level or above.
- **No raw interpolation into SAP URLs.** Build keys with `odataKey()`/`odataKeyFromInput()`,
  filters with `odataEq()`/`odataString()`, and path segments with `pathSegment()`
  (`src/core/odata.ts`). ESLint rejects `'${…}` templates and `encodeURIComponent` in `src/`.
- **Tools** are declared with `defineTool()` and an access specification (`read`, `write`,
  `destructive` per action). Destructive means it deletes, overwrites, deploys, restarts or
  removes messages. Annotations are derived from it.
- **Public contract**: tool names, input schemas and response envelopes do not change. Add optional
  parameters or new tools; deprecate with a note in the CHANGELOG.
- **A new domain** needs one entry in `src/core/domains.ts` and a folder `src/domains/<Name>/`
  exporting `defineDomain({...})`.
- Keep `strict` TypeScript and NodeNext ESM; do not loosen compiler options.
- Every behaviour change ships with a test and, if clients can observe it, a CHANGELOG entry.

## Golden snapshots

`tests/characterization/__golden__/phase0/` freezes the tool catalogue and every tool's outbound
requests. These files are never regenerated. An intended difference is added to
`JUSTIFIED_DIFFERENCES` in `tests/characterization/normalize.ts` together with the test that
asserts the new behaviour. Snapshots of later phases (`__golden__/phase1/`) may be updated with
`vitest -u` when the change is intended and reviewed.

## Dependencies

Every new dependency, runtime or dev, needs an entry in `docs/dependencies.md` (purpose, licence,
maintenance, size, advisories) and must beat the simpler option. Major upgrades of the MCP SDK,
Zod, Express, Vitest, TypeScript or the Node.js floor need a spike with a green compatibility
report first.

## Documentation

Architecture decisions go to `docs/adr/`. Regenerate the tool reference with
`npm run docs:tools` when tool schemas or descriptions change.
