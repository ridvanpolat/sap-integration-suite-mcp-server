# ADR 0010 — Generated types and the SSE transport

- Status: SSE removed in 2.0.0 (owner decision); deleting the generated types is **proposed**
- Findings: A7, D1

## Context

- `src/generated/` holds 44 files (~118,800 lines) produced by `scripts/generate-types-and-metadata.ts`
  from `specs/`. Nothing imports them (verified with knip and `grep`), yet they were compiled and
  published (176 of 302 files in the npm tarball), and every domain header claimed "build-time
  extracted metadata" that is not used.
- HTTP+SSE has been deprecated by MCP since 2025-03-26 and is classified *Deprecated* under the
  feature lifecycle in 2026-07-28; Streamable HTTP is its successor.

## Recommendation

1. Delete `src/generated/` and the generator, or move generation to an opt-in `npm run generate`
   whose output is git-ignored. Until sign-off, the files stay in the repository but are
   **excluded from compilation and from the package** (reversible: one line in `tsconfig.json`).
2. Remove SSE in a major version, with a release note.

## Decision

- **SSE is removed in 2.0.0**: the entry point, its `npm` scripts and its Express application are
  gone, and the server offers STDIO and Streamable HTTP.
- `src/generated/` and the generator stay until the owner decides.

## Consequences

Build time and package size drop. Removing SSE is breaking for legacy clients: they connect to
`/mcp` with Streamable HTTP, the HTTP transport MCP has defined since 2025-03-26.
