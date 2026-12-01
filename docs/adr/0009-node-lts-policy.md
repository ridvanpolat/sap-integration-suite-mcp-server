# ADR 0009 — Node.js LTS policy

- Status: Accepted after spike; image runtime change and single-line alignment are owner decisions
- Findings: N12 (engines allowed end-of-life Node 20; mutable base-image tag; no test workflow)

## Context

`main` declared `engines: >=20.0.0`, built the image on the mutable `node:24-alpine` tag (not
pinned by digest) and had no test workflow; only the publish workflow ran, on Node 24. Release
schedule ([nodejs/Release](https://github.com/nodejs/Release)) as of
2026-11-10:

| Line | Status | End of life |
|---|---|---|
| 20 | end of life since 2026-04-30 | 2026-04-30 |
| 22 | maintenance LTS | 2027-04-30 |
| 24 | maintenance LTS since 2026-10-20 | 2028-04-30 |
| 26 | active LTS since 2026-10-28 | 2029-04-30 |

## Spike (compatibility report)

Full suite (`vitest run`, including the subprocess tests that start the entry points with the
same Node binary) on each line, same lockfile, no code changes:

| Node | Result |
|---|---|
| 20.20.2 | 36 files, 387/387 passed (Node 20 still works, but is end of life) |
| 22.23.4 | 37 files, 395/395 passed (with coverage gates) |
| 24.22.2 | 37 files, 395/395 passed |
| 26.13.0 | 37 files, 395/395 passed |

## Decision

- `engines.node` is `>=22.0.0`: the oldest line that still receives security fixes. Raising the
  floor is listed as breaking in the CHANGELOG.
- CI runs the full gate on 22, 24 and 26.
- `@types/node` follows the floor (^22), so code cannot use APIs that Node 22 lacks.
- The container image stays on `node:24-alpine`, pinned by digest and updated by Dependabot. Node 24
  is supported until 2028-04-30.

## Open decisions (owner)

- **One line everywhere.** `engines` (≥ 22), CI (22, 24, 26), the image (24) and `@types/node` (^22)
  are compatible but not aligned on a single LTS line. **Recommended default**: standardise on 24
  (`engines >=24`, CI on 24, `@types/node` ^24) in the next major release; it is the image runtime
  and the suite passes on it. This drops Node 22 before its end of life on 2027-04-30.
- **Image runtime.** Moving the image to `node:26-alpine` (active LTS) is possible once the CI
  container job (build, Trivy scan, SBOM) is green on 26. The container build was not run locally
  (no Docker), so that part of the spike is outstanding.

## Consequences

Users on Node 20 must upgrade: npm warns about the engine mismatch (and refuses to install with
`engine-strict=true`), and Node 20 is no longer tested. Each new LTS line is added to the CI matrix
when it becomes active LTS.
