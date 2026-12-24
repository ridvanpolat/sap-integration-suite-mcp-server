# ADR 0014 — TypeScript 7, with the TypeScript 6 API for linting

- Status: **Accepted** (owner decision of 2026-12-20, Dependabot pull request #10)
- Policy: a TypeScript major needs a spike with a green compatibility report
  ([dependencies](../dependencies.md#policy))

## Context

- Dependabot proposed `typescript` 5.9.3 → 7.0.2. `npm ci` refused it, because the generator's
  `openapi-typescript` accepted only TypeScript 5. The generator is gone (ADR 0010).
- TypeScript 7 is the native compiler. Its package no longer exports the JavaScript compiler API:
  `require("typescript")` returns only the version, and 7.1 adds a new, different API.
  typescript-eslint, whose type-aware rules are part of the gate, needs the old API; 8.76 declares
  `typescript >=4.8.4 <6.1.0`.
- Microsoft's [TypeScript 7.0 announcement](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/)
  recommends running TypeScript 7 next to TypeScript 6 for such tools, through npm aliases and the
  compatibility package `@typescript/typescript6`, which Microsoft publishes from the TypeScript
  repository.

## Decision

- `"@typescript/native": "npm:typescript@^7.1.2"` provides `tsc`: the type checks of `src/` and the
  tests, and the build. It has to be 7.1 or later: typescript-eslint 8.75 declares an optional peer
  under the same name for 7.1 and later, and with 7.0.2 npm installs separate copies of its parser
  with their own TypeScript 7.1. 7.1.2 was published on 2026-12-17 without an npm provenance
  attestation; under the 7-day rule for new releases (`.github/dependabot.yml`), this change lands
  no earlier than 2026-12-24.
- `"typescript": "npm:@typescript/typescript6@^6.0.2"` provides the TypeScript 6 API that
  typescript-eslint imports (and a `tsc6` command). Nothing is compiled with it.
- `tsconfig.json` lists `"types": ["node"]`: TypeScript 6 and 7 no longer include every `@types`
  package by default. The compiler options are otherwise unchanged (`strict`, NodeNext).
- Dependabot ignores major updates of both names, as for `@types/node`: a new major needs a spike,
  and typescript-eslint has to support it first.

## Compatibility report (2026-12-20)

Locally on Node.js 22.23.4, 2 vCPUs, on top of the ADR 0010 deletion.

| Check | Result |
|---|---|
| `tsc --noEmit` (sources) with 7.1.2 | clean |
| `tsc -p tsconfig.test.json --noEmit` (tests and scripts) with 7.1.2 | clean |
| ESLint with typescript-eslint 8.75 on the TypeScript 6.0.3 API | clean |
| Build | the 95 files of `dist/` are byte-identical to those of TypeScript 5.9.3 |
| Tests | 662 passed, 1 skipped; coverage unchanged |
| Type check of the test project | 1.5–1.9 s with 7.1.2, 8.7–10.8 s with 6.0.3 (three runs each) |
| Platforms | the Linux x64 binary is statically linked and runs in the Alpine build stage; the lockfile holds the binaries for every platform, and npm installs the one it needs |

## Consequences

- Faster type checks. The published package and image do not change, since the emitted JavaScript
  is identical.
- The development tree holds two TypeScript packages, about 60 MiB together.
- When typescript-eslint supports TypeScript 7's API, `typescript` can point to TypeScript 7 again
  and the alias goes away.

## Not verified

- How Dependabot treats npm aliases. If it proposes updates under the alias names, the ignore rules
  hold back majors only.
- Windows, macOS and the container build were not run locally; CI runs them on the pull request.
