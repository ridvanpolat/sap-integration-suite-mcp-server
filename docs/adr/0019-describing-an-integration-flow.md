# ADR 0019 — Describing an integration flow, and a hash of its content

- Status: Accepted (added to section 1: application message IDs on 2026-12-26, start events and exception subprocesses
  on 2026-12-27)
- Related: ADR 0008 (redaction), ADR 0013 (diagnostic tools), ADR 0015 (published requests), ADR 0016 (structured results)

## Context

Whoever operates integration flows needs to know what each one is made of: where messages come in, which
systems it calls, with which credentials, over which queues, and how much runs through it. People collect that
in files by hand, and the files grow old. SAP knows all of it, in six places. Five of them are lists in its API.
The sixth, the sender and receiver channels, is only in the model of the flow, a file inside the ZIP archive
that the API lets one download.

A second question comes with the first: is this the same content that was checked last week, or that runs on
another tenant? A version number doesn't answer it. A draft can change without a new version, and two tenants
can hold different content under the same one.

What is known about the archive:

| Fact | Source |
|---|---|
| A flow can be downloaded in its current state (`active`) or by its version. Flows of configure-only packages can't. | `specs/CloudIntegration/IntegrationContent.yaml` |
| The model is BPMN 2.0 in XML, in `src/main/resources/scenarioflows/integrationflow/<name>.iflw`. A channel is a `messageFlow` whose properties name the adapter, the direction and the settings. SAP publishes no schema of these properties. | 199 flows in SAP's [integration recipes](https://github.com/SAP/apibusinesshub-integration-recipes) |
| A main process starts with a message or with a timer, a local one when it is called. An exception subprocess is a `subProcess` that starts with an error event, and has one end event: End Message, Error End or Escalation End. | the same: 212 main processes, 229 local ones, 204 exception subprocesses |
| The end event of an exception subprocess sets the status of the message whose error it caught: `COMPLETED` for End Message, `FAILED` for Error End, `ESCALATED` for Escalation End. | SAP's [design guidelines](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/handle-exceptions-ca95c61.md); its pages on the [End Message event](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/define-end-message-event-4774b5f.md) and the [exception subprocess](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/define-exception-subprocess-690e078.md) say otherwise for the first |
| None of these models has a document type declaration. The largest has 492 KB, 7,209 elements and 8 levels. The largest archive has 32 files and 2.5 MB unpacked. | the same |
| `parameters.prop` and `metainfo.prop` have a line such as `#Sun Dec 22 13:40:35 UTC 2019`. Java writes it whenever it [saves properties](https://docs.oracle.com/en/java/javase/21/docs/api/java.base/java/util/Properties.html). | all 195 `parameters.prop` and 16 `metainfo.prop` in them |

## Decision

### 1. One read-only tool puts the six places together

`sap_cpi_describe_integration_flow` returns, for one flow: package, saved and deployed version, inbound
endpoints, externalized parameters, channels, the names of the custom header properties of recent messages, and
the number of messages per day for seven days. A part that SAP refuses or doesn't offer is left out and named in
`basis.notes`; the others are shown. Without the flow itself there is no result.

Of a custom header property only the name is asked for and shown. It tells where a business key is logged, so
that `sap_cpi_find_messages_by_business_key` can look for one. The value would be business data.

Two facts from the model say how the status of a message has to be read. If a timer starts the flow (`started_by`), a
message is a run and not a document. If an exception subprocess ends normally (`exception_subprocesses`), a message can
be `COMPLETED` although there was an error, and a note says so. An event of a kind that the server doesn't know is
`other`: it never counts as a normal end. The same goes for one that only refers to its definition, as BPMN allows; no
flow of SAP's has one. A subprocess that starts with such an event is shown as an exception subprocess, because an empty
list would say that the flow has none.

The other place for a business key is the application message ID. Of the latest 100 messages the tool counts
those that have one, and shows the two numbers. That says whether the flow can be searched by a document number.

### 2. Of a channel, only known settings are shown

A channel has up to sixty properties, and every adapter names them differently. The tool knows which properties
hold an address, an authentication method, the alias of a credential or a key, or a queue name. It shows these and
no others. For an adapter that it doesn't know, the result can be the name and the direction alone. A property that
isn't shown can't leak.

`{{parameter}}` in a setting is replaced by the parameter's value, because a file about a tenant needs the real
address. `${header.…}` and `${property.…}` stay: they get their value when a message is processed.

### 3. Secrets are masked by name and by form

Nobody should externalize a password, and some do. The value of a parameter whose name speaks of a password, a
secret, a token, a cookie or an API key is masked, and so is the setting of a channel that uses it. A name that ends
with `alias`, `url` or `lifetime`, for example, stands next to a secret and doesn't count. In every other value the
server masks what looks like a credential: the user part and the query of a URL, `password=…` in a connection
string, what follows `Basic` or `Bearer`, JSON web tokens and private keys.

Of a value, the server looks at the first 2,000 characters and shows 500 at most. Nothing can recognise a credential
by a part of it, so values are masked before they are cut, and what stands close to the end of the 2,000 isn't shown.

That finds the usual cases, not all: a password in a parameter named `Login` is shown. Whoever may call this tool
sees what the service key can read at SAP. `MCP_REDACT_SECRETS=false` doesn't turn this masking off.
Other results have the same parameters in SAP's own form, such as that of `sap_cpi_manage_designtime_artifact` with
`configurations`. There they are masked by name only, and not at all with `MCP_REDACT_SECRETS=false`
([ADR 0008](0008-output-redaction.md)).

### 4. The server reads the archive and the model with code of its own

People write these files, so both are untrusted input:

| | Limit | Refused |
|---|---|---|
| Archive | 16 MB, 2,000 files, 100 MB unpacked, counted while unpacking | encryption, ZIP64, archives in several parts, a name that appears twice, a wrong checksum, compression other than Deflate |
| Model | 10 MB, 64 levels, 200,000 elements; 500 channels are shown | every document type declaration, and with it every entity except the five of XML and characters by number |

Nothing is written to disk, so a path in an archive has no effect. A file that breaks a limit costs its part of
the result, and the note says which limit it was.

Node.js can inflate, but reads neither ZIP nor XML. The two readers have about 250 lines together and do only
what this needs. The alternative is two or three runtime dependencies whose defaults and updates decide how safe
the parsing is.

### 5. `content-hash/v1` identifies the content

The hash is the SHA-256 of a list with one line per file: the file's SHA-256, two spaces, its path. Lines are
sorted by path. It doesn't depend on the order of the files in the archive, on their times or on the compression.
Before a `.prop` or `.properties` file is hashed, the date line that Java writes is taken out.
[content-hash.md](../content-hash.md) describes it exactly, with test vectors, so that another program gets the
same value.

The hash covers everything in the archive, including the manifest with its version and the values of externalized
parameters. So a new version has a new hash even if nothing else changed, and a changed parameter shows.

A format that others compute can't be corrected quietly. A change of the rules gets a new name,
`content-hash/v2`.

## Alternatives considered

- **Show every property of a channel.** Complete, but an adapter by somebody else can keep a password under a
  name that nobody can foresee.
- **Leave out the values of parameters.** Safe, and useless for the purpose: the address of a receiver is
  usually a parameter.
- **Hash the archive itself.** The times and the order of the files in it can differ between two downloads of
  the same version.
- **Drop all comments of a properties file, or sort its lines, before hashing.** That would also hide a change
  that a person made. Only what a machine writes is taken out.
- **Compare with a hash from SAP.** Its API gives none.

## Consequences

- One call sends about 20 requests to SAP, seven of them to count the messages of a day.
- The names of the settings come from published examples. When SAP renames one, the setting is missing in the
  result until this server knows the new name.
- Not confirmed on a tenant: the status after an exception subprocess with a normal end, about which SAP's pages
  disagree.
- Not confirmed on a tenant: that two downloads of one saved version have the same hash. The tenant check
  ([CONTRIBUTING.md](../../CONTRIBUTING.md)) downloads flows twice and compares. If they differ, the rules have to change,
  as `content-hash/v2` when a release with `v1` is out.
- **SAP blocks the download at present** ([ADR 0022](0022-reading-the-content-of-artifacts.md#what-a-tenant-has-shown)).
  The description then lacks the hash, the channels, the start events and the exception subprocesses, and a note says
  why. The rest is there: package, versions, endpoints, parameters, custom headers and messages.
