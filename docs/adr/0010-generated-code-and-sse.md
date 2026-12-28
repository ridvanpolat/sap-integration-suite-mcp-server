# ADR 0010 — Generated types and the SSE transport

- Status: **Accepted**. SSE removed in 2.0.0; the generated types and their generator deleted after
  3.0.0 (owner decisions)
- Findings: A7, D1

## Context

- `src/generated/` held 44 files (~118,800 lines) produced by `scripts/generate-types-and-metadata.ts`
  from `specs/`. Nothing imported them (verified with knip and `grep`), yet they were compiled and
  published (176 of 302 files in the npm tarball), and every domain header claimed "build-time
  extracted metadata" that is not used. Since 2.0.0 they were excluded from compilation and from the
  package.
- HTTP+SSE has been deprecated by MCP since 2025-03-26 and is classified *Deprecated* under the
  feature lifecycle in 2026-07-28; Streamable HTTP is its successor.

## Recommendation

1. Delete `src/generated/` and the generator, or move generation to an opt-in `npm run generate`
   whose output is git-ignored. Until sign-off, the files stay in the repository but are
   **excluded from compilation and from the package** (reversible: one line in `tsconfig.json`).
2. Remove SSE in a major version, with a release note.

## Decision

- **SSE is removed in 2.0.0**: the entry point, its `npm` scripts and its Express application are
  gone, and the server offers STDIO and Streamable HTTP. (STDIO followed in 4.0.0:
  [ADR 0025](0025-streamable-http-only.md).)
- **The generated types and the generator are deleted** (owner decision of 2026-12-20):
  `src/generated/`, `scripts/generate-types-and-metadata.ts`, `npm run generate` and the
  generator's development dependencies (`openapi-typescript`, `swagger2openapi`,
  `@types/swagger2openapi`).
- `specs/` stays: SAP's published API definitions are the reference for the requests the tools send
  and for reviewing them. They are not compiled or shipped.

## Consequences

- Removing SSE is breaking for legacy clients: they connect to `/mcp` with Streamable HTTP, the HTTP
  transport MCP has defined since 2025-03-26.
- Deleting the generated types changes nothing that clients or operators can observe: the files were
  not part of the build or the package since 2.0.0. The repository loses about 118,800 lines, and the
  development tree loses `openapi-typescript`, whose peer range (`typescript@^5`) blocked TypeScript 7.
- Should typed SAP payloads be wanted later, they would be generated for the endpoints the tools call
  and imported by them, not kept as an unused tree.
