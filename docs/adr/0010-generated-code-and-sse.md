# ADR 0010 — Generated types and the SSE transport

- Status: **Proposed — owner decision required before deletion**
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
2. Keep SSE for one minor release with a deprecation warning at start-up and in the README;
   remove it in the next major version.

## Consequences

Build time and package size drop; no runtime behaviour changes. Removal of SSE is breaking for
legacy clients and needs a release note.
