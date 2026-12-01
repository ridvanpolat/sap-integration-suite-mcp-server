# ADR 0009 — Node.js LTS policy

- Status: Accepted after spike; one line, Node.js 24, since 2.0.0 (owner decision)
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
same Node binary) on each version, same lockfile, no code changes, on 2026-12-01:

| Node | Result |
|---|---|
| 24.0.0 (floor) | 39 files, 404/404 passed |
| 24.22.2 | 39 files, 404/404 passed |
| 26.13.0 (forward check) | 39 files, 404/404 passed |

All 97 production and 316 development packages in the lockfile accept Node 24.0.0 in their `engines`
range. The container image (Node 24) builds, passes its health check and its scan in CI. Before this
decision the suite also passed on 22.23.4 (395/395) and 20.20.2 (387/387).

## Decision

One line everywhere, Node.js 24, which is supported until 2028-04-30:

- `engines.node` is `>=24.0.0`. Raising the floor is listed as breaking in the CHANGELOG.
- CI and the release workflows run on 24.
- `@types/node` follows the line (^24), so code cannot use newer APIs.
- The container image is built on `node:24-alpine`, pinned by digest and updated by Dependabot,
  which proposes no other major line for the image or the typings.
- `tests/regression/node-line.test.ts` fails when these stop agreeing.

## Alternatives considered

- Keep Node 22 (`>=22`, CI on 22, 24 and 26): supported until 2027-04-30, but three lines to test
  while the image uses only one of them.
- Move to Node 26 now: active LTS, and the suite passes, but Node 24 is the line the released images
  have used.

## Consequences

Users on Node 20 and 22 must upgrade: npm warns about the engine mismatch (and refuses to install
with `engine-strict=true`), and those lines are not tested. Node 22 is dropped before its end of life
on 2027-04-30. Moving to the next line repeats this spike and changes all of the above together.
