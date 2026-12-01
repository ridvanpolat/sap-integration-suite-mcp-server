# ADR 0012 — Zod 4 and MCP SDK v2 upgrades

- Status: Zod 4.6.7 through the `zod/v3` API **accepted and implemented**; Zod 4 API migration and
  MCP SDK v2 **deferred** (owner decision)
- Findings: N10 (production dependency advisories; Zod's fix requires a major upgrade)

## Context

- `main` depended on `zod` ^3.24 (3.25.76 installed), affected by
  [GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5) (high). The first
  patched version is 4.6.6; there is no patched 3.x release, so the fix is a major upgrade.
- The 46 tool input schemas are the public contract: clients receive their JSON Schema
  conversion in `tools/list`, and the Phase 0 golden snapshot freezes it.
- The MCP SDK publishes two lines: `@modelcontextprotocol/sdk` 1.32.2 (npm `latest`, released
  2026-10-23) and the split v2 packages (`@modelcontextprotocol/server` 2.4.0, released
  2026-10-23, depends on `zod` ^4.2).

## Spikes (compatibility reports)

| Variant | Type check | Tests | Published schemas |
|---|---|---|---|
| Zod 4.6.7, code unchanged except imports from `zod/v3` | 0 errors | 387/387 | identical to the Phase 0 golden for all 46 tools |
| Zod 4.6.7 with the v4 API (`zod`) | 39 errors (TS2322 ×18, TS2554 ×13, TS2344 ×4, TS2769 ×3, TS2724 ×1) | 2 files fail | all 46 input schemas differ: `additionalProperties: false` disappears (tools would accept unknown arguments) and property order changes; 3 outbound-request cases change |
| MCP SDK v2 (2.4.0) | not attempted | — | — |

SDK v2 was inspected, not ported: it implements the same protocol revision as 1.32
(`LATEST_PROTOCOL_VERSION = "2025-11-25"`, not 2026-07-28), and the server package no longer contains
the Express integration this code uses, so a port means rewriting the transport glue without a
protocol gain.

## Decision

1. Upgrade to `zod` ^4.6.7 and import the `zod/v3` compatibility API everywhere (`src/`, tests,
   scripts). The advisory is closed, published schemas are unchanged, and `npm audit --omit=dev`
   reports 0 vulnerabilities.
2. Stay on `@modelcontextprotocol/sdk` ^1.32.2.

## Deferred, with recommended defaults

- **Zod 4 API migration**: do it together with the SDK v2 port, because v2 takes v4 schemas natively.
  Before switching, add `.strict()` (or the v4 equivalent) where needed so `additionalProperties: false`
  is kept, and accept the remaining schema differences explicitly in the golden normalisation.
  Owner: maintainer.
- **MCP SDK v2**: spike again when v2 implements the 2026-07-28 revision (stateless requests, which
  also resolves ADR 0004) or when v1 is announced as maintenance-only. Owner: maintainer.

## Consequences

`zod/v3` is a supported entry point of Zod 4, but it will not receive new features; the migration
above is the exit path. The installed package grows from 5.1 MiB to 8.2 MiB.
