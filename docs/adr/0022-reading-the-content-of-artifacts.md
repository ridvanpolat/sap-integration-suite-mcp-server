# ADR 0022 — Reading the content of artifacts

- Status: Accepted. Sections 1, 4 and 5 and the consequences changed on 2026-12-27 after reviews of the code: fewer
  places in a script are masked, and `compare` doesn't call two versions equal when it can't know. *What a tenant has
  shown* added on 2026-12-30
- Related: ADR 0008 (redaction), ADR 0013 (payload access), ADR 0015 (published requests), ADR 0016 (structured
  results), ADR 0019 (content hash), ADR 0023 (changing content)

## Context

`sap_cpi_describe_integration_flow` (ADR 0019) says what an integration flow connects. It doesn't show what happens in
between: the scripts, mappings and schemas. Whoever looks for the cause of an error, reviews a change or develops with
an agent needs these files, and a way to see which of them differ between two versions.

What SAP offers:

| Fact | Source |
|---|---|
| Integration flows, script collections, message mappings and value mappings can each be downloaded as a ZIP archive | `specs/CloudIntegration/IntegrationContent.yaml` |
| The files of an integration flow can also be listed and read one by one. The list has nine types: `edmx`, `groovy`, `jar`, `js`, `mmap`, `opmap`, `wsdl`, `xsd`, `xslt`. The model and the parameters aren't among them | the same |
| For script collections, message mappings and value mappings there is no operation that reads a single file | the same |
| Content of configure-only packages can't be downloaded | [Integration Content](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/integration-content-d1679a8.md) |
| No operation lists the versions of an artifact. The version in a request is `active`, "or the version name (e.g. 1.0.5) for retrieving the current version" | the spec |

What the files look like, measured on the 199 flows in SAP's [integration
recipes](https://github.com/SAP/apibusinesshub-integration-recipes):

- A flow has 6 files in the median and 32 at most. All text is UTF-8.
- Of 292 different Groovy scripts the median has 1.2 KB and the largest 21 KB. Style sheets, schemas and mappings reach
  455 KB, one `edmx` file 2.3 MB.
- The masking that the server uses for error texts would change 67 lines in 32 of these scripts. Nearly all of them hold
  no secret, such as `new String(credential.getPassword())`, and would no longer be readable as code.

A script can also hold a password or an API key in its code. SAP says
["Avoid exposing sensitive information in scripts"](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/general-scripting-guidelines-fcbf0f2.md)
and shows how a script reads a secret from the
[security material](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/access-secure-parameters-in-scripts-fdf4ce3.md)
instead. Not everybody does.

## Decision

### 1. One read-only tool with three actions

`sap_cpi_read_artifact_content`:

| Action | Returns |
|---|---|
| `list` | Every file in the artifact with its size and SHA-256, and the content hash of the whole |
| `read` | The text of one file, by lines. `path` names it, as `list` shows it |
| `compare` | The files that were added, removed or changed between two versions of the artifact, with both hashes |

It takes `artifactType` (`integration_flow`, `script_collection`, `message_mapping` or `value_mapping`), `artifactId`
and `version` (`active` by default). `compare` also takes `otherVersion`. To compare two tenants, a caller asks both
servers for the list: equal files have equal hashes.

SAP's description leaves open what it sends for the number of an older version ([a tenant has none of
them](#what-a-tenant-has-shown)). If it sent the current one, `compare` would find no difference and be wrong. So a
result also has the version that the manifest in the archive names, which is
the one of the package in all 166 artifacts of the recipes that have a manifest. If that is another number than the one
asked for, or two versions have the same archive, a note says so, and `compare` doesn't call them equal.

### 2. The ZIP archive is the source

Each action downloads the archive, `compare` two of them. It is the only published way that works for all four types,
one request gets everything, and the content hash comes from the same bytes that are shown. The limits for archives in
ADR 0019 apply. Nothing is kept between two calls.

SAP also hands out the archives of data types, message types, fault message types and service interfaces. They can
follow when somebody needs them.

### 3. Off unless the operator allows it

`MCP_ALLOW_CONTENT_READS=true` switches the tool on. Without it the tool isn't offered, and an update of the server
doesn't suddenly show the scripts of a tenant to everybody with `sap.read`. Design-time content is no payload (ADR
0013), so it isn't covered by `MCP_ALLOW_PAYLOAD_ACCESS`: a deployment for development doesn't need the bodies of
messages.

### 4. Which files are shown

- **Text is shown for the types that SAP calls resources**, by their usual endings (`.groovy`, `.gsh`, `.js`, `.xsl`,
  `.xslt`, `.mmap`, `.opmap`, `.xsd`, `.wsdl`, `.edmx`), for JSON and XML files next to them, and for the content of a
  value mapping. Everything else is listed with its size and hash.
- **The model of a flow (`.iflw`) and its parameters are listed, and not shown.** A channel can keep a password under a
  name that nobody can foresee (ADR 0019, section 2). `sap_cpi_describe_integration_flow` shows the settings that are
  known.
- A Java archive, a file that isn't UTF-8 and one of more than 1 MB have only a size and a hash.
- `read` returns 500 lines unless the caller asks for more, up to 2,000 lines and 200 KB. `page` says how to get the
  rest. A line that is too long for one result is cut, and a note says so. That happens in 3 of the 1,221 files in the
  examples above.

### 5. Secrets in code are masked by their value

In code, `password = …` is usually followed by a call and not by a password. So only **literals** are masked: a text in
quotes that is assigned to, or passed with, a name that speaks of a password, a secret, a token or a key; a parameter
such as `client_secret=…` inside a text; what follows `Basic` or `Bearer`; JSON web tokens; the lines of private keys;
and the user part of an address. In the examples above it masks 6 places in 5 of 367 scripts and style sheets, and none
in the schemas and mappings.

**A mark should not hide code.** Whoever reads a script has to see what it does, and a quotation mark or a `<password>`
in a comment could make the code after it look like a secret. So a mark stands only for something that has the form of
one:

- It never covers a line break. Of a private key each line is masked by itself, and of what stands between them nothing.
- It is one word, or the words of a pass phrase. Neither has what looks like a call, the start or end of a `/* */`
  comment or a further assignment in it. With signs other than those of a key or a token, it has 100 characters at most.
- What is filled in when the code runs, such as `${…}`, stays visible.
- Without quotation marks, as in `password=…`, it can be the name of a variable. If a space or a semicolon stands before
  that name, the value has to look random, or stand in a text of one line that begins with a letter or a digit. What has
  dots between names, such as `json.access_token`, stays visible then. So does a plain word in a comment, such as
  `// password=summer`.

One word is masked whatever it means: a name between two quotation marks that belong to other texts can disappear. The
result says how many places are masked, and the file itself is in SAP.

A file is masked before it is cut into lines. The result says how many places were masked and how many characters they
have, so that nobody takes the text for the original. ADR 0023 refuses to write a text back that holds such a mark. The
hashes are those of the original: whoever knows all of a file but a short password in it can try out passwords until the
hash fits.

This finds the usual forms, not all. A key in a constant named `K1` is shown. `MCP_REDACT_SECRETS=false` doesn't switch
this masking off.

### 6. All of it is untrusted

File names and texts are written by people, and a comment in a script can hold instructions for a model. Both stand only
in `untrusted` (ADR 0016). The tool only reads, so what a text says has no effect here.

## Decisions for the owner

| Question | Recommended | Alternative |
|---|---|---|
| Is the tool offered without being switched on? | No (section 3) | Yes, like every other tool that reads. Or together with payload access |
| Is the model of a flow shown? | No (section 4) | Yes, masked. An agent could then explain the steps of a flow, and settings of unknown adapters could show a secret |

## Alternatives considered

- **SAP's operations for single files.** They need one request for each file, exist for integration flows only, and give
  neither the model nor a hash of the whole.
- **Three tools.** Each tool takes room in a model's context, and some clients and gateways limit their number.
- **The export tool** (`sap_export_get`). It returns whole archives in Base64 and masks nothing. That is right for a
  backup and no help to a model. It is off by default as well.
- **A comparison line by line.** The caller has both texts after two calls of `read`. This can be added later.

## What a tenant has shown

On 2026-12-30 the tool ran against a test tenant on Cloud Foundry.

- **SAP refused every download with 403**, for all flows and script collections, also for new ones of our own: "The
  integration content cannot be downloaded due to security restrictions. For more information and instructions on how
  to request temporary access, see SAP Note 3869706." The service key had the role for viewing packages. The note needs
  an SAP user; it says whom the block concerns and why. The tool answers `NOT_AVAILABLE` with SAP's reason, so that
  nobody looks for a missing role. It takes no other way to the same content.
- **The tool stays** (owner decision of 2026-12-30), for tenants with temporary access and for the time after the block.
- **SAP has the current version of an artifact only.** As soon as version 1.0.1 was saved, it answered 404 for 1.0.0.
  That fits the words of its definition, "for retrieving the current version". So on such a tenant `compare` can't show
  what has changed since an earlier version. The tool answers `NOT_AVAILABLE` and names the current version. Whoever
  wants to see later what has changed keeps the result of `list`: equal files have equal hashes.

## Consequences

- One tool more in `tools/list`, for deployments that switch it on. The role for viewing packages
  (`WorkspacePackagesRead`) is enough for it.
- To read a file means to download the whole artifact each time. Half of the archives in the recipes have between 6 and
  44 KB.
- A client that hands both forms of a result to its model pays twice for a file (ADR 0016).
- **Not confirmed on a tenant**: that two downloads of one version are equal (ADR 0019), without which `compare` would
  show too much. `scripts/verify-tenant.ts` finds out where SAP allows downloads.
