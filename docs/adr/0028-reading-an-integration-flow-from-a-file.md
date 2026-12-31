# ADR 0028 — Reading an integration flow from a file

- Status: Accepted (owner decision of 2026-12-31)
- Related: ADR 0019 (describing an integration flow, and a hash of its content)

## Context

`sap_cpi_describe_integration_flow` downloads the ZIP archive of an integration flow and reads in it what starts the
flow, its channels, how its exception subprocesses end, and the hash of its content (ADR 0019). A program that already
has such an archive, for example from a version control system, could use the same code. It needs neither the server nor
SAP for that.

The package offers the server and nothing else. A program can import any compiled file by its path, because
`package.json` has no `exports`. But nothing says which of these files stay where they are, they come without types, and
every release can move or change them.

## Decision

1. **The package gets a second entry point, `sap-integration-suite-mcp-server/flow-content`**, with three functions:

   | Function | What it returns |
   |---|---|
   | `readFlowContent(archive, parameters)` | `hash`, `startedBy`, `channels`, `exceptionSubprocesses`, and in `notes` what couldn't be read. As in the tool, a channel has known settings only, and what looks like a credential is masked. So is the value of a parameter whose name speaks of a secret |
   | `readZip(archive, limits)` | the files of a ZIP archive. It fails if the archive is damaged or goes beyond the limits of the caller |
   | `namesSecret(name)` | whether a parameter with this name may hold a secret |

   They work on what the program hands them. None of them calls SAP, reads a setting or writes a file.

2. **The version of the package covers them**, like a tool: a minor version can add fields and values, and only a major
   version removes or renames something. Their types are written out in `src/flow-content.ts`. An inner change that
   doesn't fit them doesn't compile. No other types are published.

3. **`package.json` gets `exports`**, the list of what a program can import. It has the server, the new entry point, and
   every file of the package under its path, so that no program breaks. The files below `dist` aren't covered by the
   version, and the next major version can take them off the list.

## Alternatives considered

- **No `exports`, and a documented path such as `dist/flow-content.js`.** Nothing could break. But inner files would stay
  as easy to import as the public one, and closing them later would be no easier.
- **A package of its own.** It would be right for a larger library. For three functions it means a second release each
  time.
- **A tool that takes an archive.** A program would need a running server, and send up to 16 MB in Base64 through a
  protocol for models.
- **No entry point.** Any program can compute the [hash](../content-hash.md), whose rules are published. The rest would
  be written a second time, and every new adapter would have to be found out twice.

## Consequences

- Three functions and their types can't change before the next major version.
- `require` needs the whole name of a file below `dist`, with `.js`. For `import` that was always so.
- The build runs the compiler a second time, for the types of this one file.
- Archives come from programs that this server knows nothing about. That changes nothing for the code that reads them:
  every archive has been untrusted input before (ADR 0019, section 4).
