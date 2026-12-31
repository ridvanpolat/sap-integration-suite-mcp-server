# Contributing

## Setup

```bash
npm ci
npm run verify   # lint, type checks, formatting, tests with coverage gates, build
```

Node.js 24. Tests never touch the network: `tests/setup/no-network.ts` fails any test that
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
npm pack --dry-run                   # only dist/**/*.js, one .d.ts and the listed documents
```

Never skip, delete or weaken a test, lower a coverage threshold or disable a lint rule to get
green. If a test encodes behaviour you change on purpose, change the assertion to the new
contract in the same commit and explain why in the commit message.

## Rules for code

- **One log, on stderr.** No `console.*` in `src/` (ESLint enforces it). Log through the
  structured logger (`src/core/logger.ts`); never log tokens, cookies, authorization headers,
  secrets or payloads at info level or above.
- **No raw interpolation into SAP URLs.** Build keys with `odataKey()`/`odataKeyFromInput()`,
  filters with `odataEq()`/`odataString()`, and path segments with `pathSegment()`
  (`src/core/odata.ts`). ESLint rejects `'${…}` templates and `encodeURIComponent` in `src/`.
- **Tools** are declared with `defineTool()` and an access specification (`read`, `write`,
  `destructive` per action). Destructive means it deletes, overwrites, deploys, restarts or
  removes messages. Annotations are derived from it.
- **Roles at SAP**: a new tool or action needs an entry in `src/domains/<Name>/permissions.ts`, from
  SAP's documentation. `--check` and the role tables of the runbook are made from these lists, and the
  conformance test compares them with every request.
- **Results**: a new tool declares an `outputSchema` (`src/core/results.ts`) and hands its result over in both
  forms: `ctx.ok(result, { structured })`. Text that somebody else can write goes into `untrusted`, and an
  error text that repeats words of SAP or of the caller is marked with `{ quoted: true }`
  ([ADR 0016](docs/adr/0016-structured-results.md)).
- **Public contract**: tool names, input schemas, response envelopes and the field names of structured
  results do not change. Add optional parameters, fields or new tools; deprecate with a note in the CHANGELOG.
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

## The Python client

The other tests call the server with the TypeScript SDK, which shares its protocol code with the
server. `tests/python/` calls the built server with the official Python SDK and a bearer token. The CI job
"Python client" runs it. By hand, with Python 3.11 or later on Linux or macOS:

```bash
npm run build
python3 -m venv <folder>
<folder>/bin/pip install --require-hashes -r tests/python/requirements.txt
PYTHON=<folder>/bin/python npx tsx tests/python/run.ts
```

`requirements.txt` is made from `requirements.in`; run
`pip-compile --generate-hashes --strip-extras requirements.in` in that folder after a change.

## The Collector example

`tests/collector/run.ts` runs the OpenTelemetry Collector with the configurations of
`deploy/opentelemetry-collector` and checks that every audit record of the built server arrives. The CI job
"Collector example" runs it. By hand, with Docker on Linux:

```bash
npm run build
npx tsx tests/collector/run.ts
```

## Checking against a real tenant

For maintainers with a test tenant. The script calls every read action, reads every resource and
writes the outcome to `docs/compatibility.md`, with the date, the server version and the platform:

```bash
DOTENV_CONFIG_PATH=<settings file outside the repository> npx tsx scripts/verify-tenant.ts
```

- The settings are those of `.env.example`, for the services to check. Use a service key with the
  read-only roles of the [operations runbook](docs/operations.md#roles-at-sap).
- It sends reads and token requests only, whatever the settings say. So the two checks of an artifact that SAP takes as
  a `POST` aren't run, although they change nothing.
- The file holds outcomes, error codes, times and the names of published fields, never a value of the
  tenant. SAP's error texts can hold some, so they are printed and not written. Read the file before
  you commit it.
- `MCP_ALLOW_PAYLOAD_ACCESS=true` includes the calls that return the content of messages, and
  `MCP_ALLOW_CONTENT_READS=true` those that read the files of integration artifacts.
- With `MCP_AUTH_ISSUER`, `MCP_AUTH_AUDIENCE` and a client application in `VERIFY_CLIENT_ID` and
  `VERIFY_CLIENT_SECRET`, one more call goes through the HTTP server with a token of that identity
  provider. Microsoft Entra ID also needs `VERIFY_SCOPE=api://<application ID>/.default`.

## Dependencies

Every new dependency, runtime or dev, needs an entry in `docs/dependencies.md` (purpose, licence,
maintenance, size, advisories) and must beat the simpler option. Major upgrades of the MCP SDK,
Zod, Express, Vitest, TypeScript or the Node.js floor need a spike with a green compatibility
report first.

## Documentation

Architecture decisions go to `docs/adr/`. Regenerate the tool reference and the role tables with
`npm run docs:tools` when tool schemas, descriptions, permissions or numbers of requests change.
Tests fail while they are out of date.

## Releases

For maintainers. Rulesets protect `main` (pull request with green required checks, no force
push, no deletion) and the `v*` tags (no update, no deletion), so the version bump goes through a
pull request like any other change, and a published tag is final: fix a bad release with a new
patch version. npm never accepts the same version twice.

1. On a branch `release/<version>`, set the version with
   `npm version <version> --no-git-tag-version` (package.json and package-lock.json), in both
   `version` fields of `server.json`, and in the image tag of `deploy/kubernetes/deployment.yaml`.
   Tests fail while any of them differs from `package.json`.
2. Move the `[Unreleased]` entries of `CHANGELOG.md` under `## [<version>] - <date>`, with a
   migration note for every change that clients or operators can observe.
3. Open a pull request and merge it once every check is green.
4. Publish a GitHub release on the merge commit, with the tag `v<version>` and notes for users:
   `gh release create v<version> --target <merge commit> --title v<version> --notes-file <notes>`.
5. The release starts two workflows. Each first runs the CI gate, without the tests on Windows and
   macOS, and stops unless the tag is `v` plus the package version. Those two have passed on the pull
   request, so a release has to be on the merge commit of `main`, never on another one:
   - `publish.yml` publishes to npm with trusted publishing and provenance (no token), then
     publishes `server.json` to the MCP Registry with GitHub OIDC, after the package is visible.
   - `publish-ghcr.yml` pushes the image as `<version>`, `<major>.<minor>`, `<major>` and
     `latest`, with SBOM and provenance, and attests its build provenance.
6. Check the result:

   ```bash
   npm view sap-integration-suite-mcp-server@<version> dist.attestations
   gh attestation verify oci://ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:<version> --owner ridvanpolat
   curl -s "https://registry.modelcontextprotocol.io/v0/servers?search=io.github.ridvanpolat/sap-integration-suite-mcp-server"
   ```
