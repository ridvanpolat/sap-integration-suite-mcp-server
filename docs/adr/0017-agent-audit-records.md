# ADR 0017 — One audit record for every agent call

- Status: Accepted (owner decision of 2026-12-24, with the answers in section 9). What it says about STDIO ended with
  4.0.0 ([ADR 0025](0025-streamable-http-only.md))
- Related: ADR 0006 (observability), ADR 0011 (technical identity), ADR 0016 (structured results)

## Context

A deployment calls SAP with one technical user (ADR 0011), so SAP's logs name that user for every call.
Which agent called, and for which person, only this server knows. Its events answer that today, but not
well enough for a SIEM:

- Calls that read are in `tool.call` at level `info`, so `LOG_LEVEL=warn` drops them. Resource reads have
  no event of their own.
- No event of a call names the customer, the tenant or the landscape, and none says whether a person stands
  behind the call.
- The event is written after the call. If the process ends in between, a change leaves no trace here.
- Nobody notices that an event is missing.
- `audit` shows every argument except those on a list of exclusions. That is bearable in a log that stays
  on the platform, and too much for a stream that leaves it.

## Decision

### 1. A stream of its own

`MCP_AUDIT_OUTPUT` is `stderr` or the absolute path of a file. It is off by default and doesn't depend on
`LOG_LEVEL`. The stream is newline-delimited JSON, one record per line. The events `audit`, `tool.call` and
`sap.request` stay as they are in 3.x.

With the stream on, `MCP_CUSTOMER` and a tenant name (`MCP_TENANT`, or its default) are required, because a
record has to say where it comes from. Without them the server doesn't start.

### 2. Seven kinds of records

| `type` | Written |
|---|---|
| `server_started`, `server_stopped` | once each, with the settings that matter for security |
| `heartbeat` | every five minutes |
| `tool_call` | after a call that reads; once for a call that this server refuses, and for a change that ended before it could start |
| `resource_read` | after a resource read, a refused one included |
| `change_requested` | before a call that can change something reaches SAP |
| `change_completed` | after that call, with its outcome |

"Can change something" is the access level `write` or `destructive` of ADR 0003. A call with invalid
arguments, to a tool that isn't offered or to one that doesn't exist gets a `tool_call` record too, and an
attempt to read a resource of that kind a `resource_read`. The name of a tool or a resource that doesn't exist
isn't repeated, because it is any text the caller likes. A message that the protocol itself rejects, for example
for a malformed `_meta`, is no call and gets no record.

```json
{
  "schema": "agent-audit/v1",
  "type": "change_completed",
  "time": "2026-12-24T08:00:01.318Z",
  "instance_id": "7d0f3c52-5f0e-4a53-9a0e-0a2f6f1f7c11",
  "seq": 42,
  "product": "sap-integration-suite-mcp-server",
  "product_version": "3.2.0",
  "channel": "mcp",
  "source": { "customer": "acme", "tenant": "acme-prod", "landscape": "prod" },
  "actor": { "authenticated": true, "client_id": "b7c1…", "subject": "4f2a…", "acted_for": "4f2a…" },
  "operation": {
    "tool": "sap_cpi_manage_runtime_artifact",
    "action": "undeploy",
    "access": "destructive",
    "service": "cloud-integration"
  },
  "sap": { "ci": { "iflow": { "id": "acme_orders" } }, "client_id": "sb-…" },
  "arguments_sha256": "9f86d081884c7d65…",
  "call_id": "0b0d9c1e-3f0b-4a39-8d0c-9c6f0f6b8f55",
  "trace_id": "4bf92f3577b34da6a3ce929d0e0e4736",
  "request_correlation_id": "a1b2c3d4e5f60718.12",
  "outcome": "success",
  "duration_ms": 1318
}
```

- `call_id` is the same in the two records of a change.
- `trace_id` comes from the caller, if it sent one, and goes on to SAP. `request_correlation_id` goes to SAP
  as `X-Correlation-ID`. They lead to the records of both.
- `sap.client_id` is the client ID of the service key. It isn't a secret. SAP's audit log
  [names it](https://github.com/SAP-docs/btp-cloud-platform/blob/main/docs/50-administration-and-ops/audit-log-retrieval-api-usage-for-subaccounts-in-the-cloud-foundry-environment-30ece35.md)
  when the server gets a token. Whether the events of the single services name it as well has not been tested
  against a tenant. If the key is replaced while the server runs, the last record of a call names the client whose
  token the call carried, or the one that tried to sign in when there was no token. `change_requested` is written
  before that is known.
- A list has a `result_count`, a failed call an `error_code` (ADR 0007).

| `outcome` | Meaning |
|---|---|
| `success` | the call ended without an error |
| `denied` | this server refused it and sent no request of it to SAP. At most a token was fetched |
| `error` | it failed and changed nothing: no changing request left the server, or SAP refused it |
| `unknown` | it failed after a changing request was sent, and SAP didn't clearly refuse it, or an earlier part of the call had worked. Look in SAP |

SAP answers a batch request with 202 even when it refuses the change inside. Such a failure counts as `unknown`.

### 3. A change is recorded before SAP is called

1. The call passes every check of this server: tool list, profile, scopes, payload access, concurrency.
2. `change_requested` is written and flushed.
3. Only then the tool runs, including the request for a token.
4. `change_completed` is written.

If step 2 fails, the answer is the error `AUDIT_UNAVAILABLE` and SAP isn't called. The error is retryable in
the sense of ADR 0016, because nothing was sent. The call then ends with a `tool_call` record and the outcome
`denied`, if the output works again by then. When only the flush failed, the `change_requested` can be in the
stream all the same; both have the same `call_id`.

There is a second barrier in the client that calls SAP: a call that is classed as reading can send `GET`
only, with the stream on or off. No such call sends anything else today. The barrier makes sure that a wrong
classification can't lead to a change without a record. Since [ADR 0024](0024-checking-and-handing-over.md) there is
one exception: checks of SAP that take a `POST` and change nothing, which the tool has to declare.

### 4. Who called, and for whom

`actor` holds the client application and the subject from the validated token, as the events do today.
`acted_for` names the person, and only when the token proves that access was delegated:

| Token | Proof | Source |
|---|---|---|
| from any issuer, with an `act` claim | The token's own subject is the person, `act` is the acting party | [RFC 8693, section 4.1](https://www.rfc-editor.org/rfc/rfc8693#section-4.1) |
| from Microsoft Entra ID, with `scp`, and `idtyp` isn't `app` | `scp` is "only included for user tokens"; `idtyp` is `app` in an app-only token | [claims](https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference), [optional claims](https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference) |

The second rule applies to Entra's issuers only. Okta, for one,
[puts scopes into `scp` as well](https://developer.okta.com/docs/api/openapi/okta-oauth/guides/overview/), also
in tokens without a person. In every other case `acted_for` is left out: it is never guessed, and never
taken from a header or from `_meta`, where anybody can write anything. Another issuer gets a rule when its
documentation names a claim that proves it.

- An agent that signs in as itself is named by its client ID. Who asked it stands in its own records, and
  `trace_id` links the two.
- On STDIO nobody signs in. The records say `"authenticated": false` and name no client.
- The IDs come from the token as they are. With `MCP_AUTH_SUBJECT_CLAIM=email` the stream holds e-mail
  addresses, so an ID such as Entra's `oid` is the better choice.

### 5. What was called

**Identifiers are shown.** Each tool declares which of its parameters identify an object in SAP, such as an
integration flow, a queue or an alias, and only those are written. A value that isn't one word of at most 200
characters is written as `null`. A test makes sure that every tool that can change something declares its
identifiers. SAP's main objects are in `sap`, all others in `targets`:

| Field | Object |
|---|---|
| `sap.ci.package.id` | Integration package |
| `sap.ci.iflow.id` | Integration flow, by the ID of its artifact |
| `sap.ci.iflow.name` | Integration flow, where a tool takes its name |
| `sap.ci.mpl.id` | Message processing log, by the GUID of the message |
| `sap.ci.correlation.id` | Correlation ID of messages that belong together |

A record names what the call was about, not everything that its arguments mention. A tool with several actions
declares which of them use an identifier, and for all others it is left out: `deploy` takes an artifact, so a
package that the caller adds appears only in the hash. Otherwise an agent could file a change under an object of
its choice. A test compares the records of every action with the requests that reach SAP. A call that names an
action the tool doesn't have is refused, and its record shows every identifier in it.

Three arguments say where data goes: the address of a webhook, the target of an API proxy and the host of an API
provider. Their host is shown, as `targets.webhook_host` or `targets.target_host`. The rest of an address can
hold a secret, so it isn't.

**Everything else is a hash.** `arguments_sha256` is the SHA-256 of the arguments as the caller sent them, in
the canonical form of [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785). A caller that keeps its own log
computes the same value, and the two can be compared. A call without arguments counts as `{}`. Text that isn't
valid Unicode has no canonical form; a call with it is refused as `INVALID_REQUEST` while the stream is on.

Payloads, results, error texts, search values, filters and business keys are never written. **The stream is
confidential all the same**: whoever can guess a short argument can check the guess against the hash.

Identifiers are the caller's words. A program or a model that reads the stream treats them as data and never
as an instruction.

### 6. When a record counts as written

| | A file | `stderr` |
|---|---|---|
| `change_requested` | is on the disk (`fsync`) | has been handed to the pipe. Whether the platform keeps it, the server can't see |
| Every other record | has been handed to the operating system | the same |
| Survives a crash of the server | yes | yes |
| Meant for | STDIO, virtual machines | containers, Kubernetes |

- **File.** Opened at the start, with mode `0600` when it is created. The server appends and never deletes or
  rotates. Before each record it checks whether the path still leads to the open file and opens it again after
  a rotation. When it opens a file, it flushes the directory as well, so that a power failure can't take a new
  file away; Windows doesn't allow that. After a line that a full disk or a crash cut off, the next record starts
  on a new line. What another server is writing shows in parts for a moment, so a line counts as cut off only
  after a quarter of a second without a change. A path that isn't a regular file, a symbolic link included, stops
  the start.
- **`stderr`.** Log lines and records share the stream. Only records have the field `schema`. On STDIO, the
  client that started the server receives `stderr` and may keep it, so use a file there.
- Records are written in the order of `seq`. A write that takes longer than five seconds has failed. That is
  how the server notices a pipe that nobody reads. On Windows it can't, because there a write to a pipe
  [blocks the whole process](https://nodejs.org/docs/latest-v24.x/api/process.html#a-note-on-process-io); use a
  file.
- A record is shorter than 16 KB, where container runtimes
  [split a line](https://github.com/containerd/containerd/blob/main/docs/cri/config.md).

### 7. When a record can't be written

| What fails | What happens |
|---|---|
| The output can't be opened at the start | The server doesn't start |
| `change_requested` | `AUDIT_UNAVAILABLE`, SAP isn't called |
| `change_completed` | The caller gets the real result. An error would invite it to repeat the change |
| The record of a read or of a refused call | The call is answered as usual, and the record is lost |

Every loss is counted in a metric, `/readyz` answers `degraded`, and the log says once that the output failed
and once that it works again.

**Missing records are visible.** `instance_id` is new for every process, and `seq` counts its records from 1
without a gap. A record that couldn't be written uses up its number. A reader can therefore rely on three
rules:

- A gap in `seq` means that records were lost.
- No record of an instance for ten minutes, and no `server_stopped`: the process died or the stream is blocked.
- A `change_requested` without a `change_completed`: the outcome is unknown. Look in SAP.

### 8. The format

- [`schemas/agent-audit/v1.json`](../../schemas/agent-audit/v1.json) describes every record (JSON Schema
  2020-12). `product` and `channel` say where a record comes from when several programs write in this format.
- New optional fields and new types can appear in a minor version, so a reader ignores what it doesn't know.
  Removing or renaming a field, or changing its meaning, makes a `v2`.
- `server_started` and `server_stopped` have a `settings` object: transport, authentication, issuer, tool
  profile, allowed tools, tool visibility, payload access, redaction, export tool, and per service the host and
  the client ID. A later setting that matters for security gets its field here.
- The server sends the stream nowhere. An [example](../../deploy/opentelemetry-collector/README.md) shows how the
  OpenTelemetry Collector picks it up from a file and from a container's output, and CI runs it. Shippers can
  deliver twice, and `instance_id` with `seq` identifies a record.

### 9. Decisions of the owner

| Question | Decision | Not chosen |
|---|---|---|
| What are the names in `sap`? | Those in section 5: one object for each thing, with its `id` inside. The Elastic Common Schema [asks for nested objects](https://www.elastic.co/docs/reference/ecs/ecs-guidelines) as well, so a SIEM with such an event model can take these fields over as they are. Fixed from the first release with this stream on | The flat names of ADR 0016, such as `integration_flow_id` |
| What happens to reads while the output fails? | They go on, and the gap is visible. In an incident, a full disk shouldn't also take the diagnosis away | They are refused like changes |
| Are customer and tenant required? | Yes, see section 1 | The start only warns |
| What is hashed? | The arguments as sent, without a key | A hash with a secret key: it can't be guessed, and callers can't compare it either |
| Are records chained by hash? | Not in v1 | Each record holds the hash of the one before. That proves a later change only to somebody who keeps the last hash elsewhere |

## What can go wrong

| Threat | Answer |
|---|---|
| An agent hides a change by filling the disk or blocking the output | Changes are refused, reads show as a gap |
| An identifier holds a line break to fake a record | JSON escapes it, and such a value isn't one word, so it is written as `null` |
| Secrets or business data leak through the stream | Closed list of identifiers instead of a list of exclusions. A test sends every known call with marked values and looks for them in the stream |
| Somebody changes the file afterwards | Not prevented here. Let a shipper take the records off the machine quickly, and give nobody else write access |
| The stream shows what people do at work | The records name people by their ID. Decide with whoever is responsible for data protection who reads them and how long they are kept |

## Alternatives considered

- **Extending the `audit` event.** Programs read it today, it comes after the call, and it shares its place
  with the log. It stays as it is.
- **Refusing every call when a record can't be written.** Safer for the record, and it stops the diagnosis when
  it is needed most (section 9).
- **Sending the records from the server** (syslog, HTTP, OTLP). That needs credentials, buffers and repeats in
  the server. A log shipper has them.
- **A general event format** such as OCSF. The SAP objects would still be extensions of it, and every reader
  would need them. A shipper can translate.
- **A database or a queue as a buffer.** The server keeps no state (ADR 0004).

## Consequences

- With the stream off, nothing changes: no new error, no new line, no cost.
- With it on, a change waits for its first record. On a test machine (ext4 on a virtual disk) writing and
  flushing one took 12 ms in the median and 18 ms at the 95th percentile. A read takes about 0.4 ms longer.
- An operator has one more thing to watch, because changes stop when the output fails. That is intended.
- The error code `AUDIT_UNAVAILABLE` is new and can appear only with the stream on.
