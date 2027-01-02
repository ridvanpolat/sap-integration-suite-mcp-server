# ADR 0013 — Tool visibility, payload access and diagnostic tools

- Status: Accepted (owner decision of 2026-12-19, after an external review of the server; section 6
  added on 2026-12-24, the number of requests in section 5 on 2026-12-26). Since 2026-12-27 a tool can need a setting of
  its own ([ADR 0026](0026-listing-ended-messages.md)). Since 2027-01-02 more data needs payload access
  (section 1)
- Related: ADR 0002 (scopes), ADR 0003 (access classification), ADR 0008 (redaction)

## Context

Since 2.0.0 every tool call is classified as read, write or destructive and refused when the tool
profile or the caller's token does not allow it (ADR 0003). Three gaps remained:

- **The tool list was the same for every caller.** A read-only deployment and a caller with a
  read token still saw `delete`, `undeploy` and `purge` in the list. A model that sees an action
  tries it, and text it reads in SAP data can talk it into trying. The call was refused, but the
  action should not have been on offer.
- **Calls that return business payloads were always available.** Message bodies, attachments and
  stored entries can hold personal and commercial data, which then enters the model's context and
  leaves the SAP landscape. They are also the place where an attacker can put text for the model
  to read.
- **Operations questions needed several raw OData calls.** "What is failing?" meant a query, a
  second query per message for the error text, and a model that adds up rows. Raw rows are long,
  and counting them is where a model makes mistakes.

## Decision

### 1. Payload access is off by default

Access specifications can mark calls that return business payloads (`payload` in
[`src/core/access.ts`](../../src/core/access.ts)): the whole tool, or some values of its dispatch
argument. Such a call is refused with `[PAYLOAD_ACCESS_DISABLED]` before any request to SAP unless
`MCP_ALLOW_PAYLOAD_ACCESS=true`. The refusal is written to the audit log.

| Tool | Calls that need payload access |
|---|---|
| `sap_eic_manage_message_store` | `get_entry_payload`, `get_attachment_payload` |
| `sap_eic_manage_data_stores` | `get_entry_payload`, `get_variable_payload` |
| `sap_eic_manage_messaging_queues` | `get_message_payload` |
| `sap_cpi_manage_messaging_queues` (since 3.3) | `get_message_payload` |
| `sap_em_consume_message` | every call |
| `sap_export_get` | `$value` of message store entries and attachments, message processing log attachments, traced messages, B2B documents and acknowledgements, data store entries, variables, JMS messages, log files and log file archives |
| `sap_export_get` (since 5.0) | a `$value` behind a name that has none in SAP's definitions; the exchange properties of a traced message; in Open Connectors the runs of a formula and the events of a connector |
| every tool of Cloud Integration and the Edge Integration Cell with an argument `expand` (since 5.0) | one that leads to the exchange properties of traced messages |

The export tool takes a free path, so it decides from the names in the path: the last one is `$value` and
the one before it is in the list in [`src/core/export-content.ts`](../../src/core/export-content.ts).
The list also has SAP's links from one object to another, such as
`/BusinessDocuments('…')/SenderFunctionalAcknowledgement`, and
`tests/conformance/published-requests.test.ts` looks for them in SAP's definitions. OData servers also take a
name behind its container, as in `Container.MessageStoreEntries('…')`
([Apache Olingo 2](https://github.com/apache/olingo-odata2/blob/bed23e77f9735c0094b5784aa0d7e3ee972018be/odata2-lib/odata-core/src/main/java/org/apache/olingo/odata2/core/uri/UriParserImpl.java#L80),
for example), so the part of a name in front of a dot or behind it counts as well.
Design-time content (integration flow and script archives) and error texts are not payloads.

SAP can have more than it publishes, and nobody can tell what a `$value` that isn't in its definitions returns. So while
payload access is off, the tool reads a `$value` only behind a name that it knows: the files of artifacts, packages
and partners, error texts, certificates, public keys and the like. Of these only the file of a partner
(`BinaryParameters(…)/Value/$value`) isn't in SAP's definitions. A single field can be read as JSON, without `/$value`.
As a text it also needs `MCP_REDACT_SECRETS=false` ([ADR 0008](0008-output-redaction.md#the-export-tool-returns-data-as-json-only)).

Some payloads are in SAP's JSON:

- **Exchange properties of a traced message.** SAP
  [counts them to the content of a message](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/tracing-the-execution-of-an-integration-flow-4ec27d3.md),
  and one can hold the whole body. They have an address of their own, and `$expand` puts them into the answer to another
  one. So the export tool looks for their name in both, and the other tools look for it in `expand`. Servers read queries
  differently, so every tool also finds the name with escaped letters, an option behind a `;`, and an `expand` in the
  value of another option, such as `filter`. What a change saves is no query, and it can have such an address in it. Only
  Cloud Integration and the Edge Integration Cell trace messages. Elsewhere a queue or an object can have this name.
- **What the steps of a formula have sent and received**
  ([reference of the formulas](https://cloud-elements.github.io/docs/guides/formulasC2/reference)). It has addresses of
  its own, and it can be in a run. [SAP's definition](../../specs/OpenConnectors/SAPOpenConnectorsPlatformAPI.yaml)
  describes a run with its steps and without, and only the second has addresses. As long as nobody has seen which one SAP
  returns, the export tool refuses every run, also in a list.
- **Events of a connector.** They hold the record as the other system sent it (`notifiedData` and `providerData`). Whether
  an event was delivered and how many there were is none.

`tests/conformance/published-requests.test.ts` compares the last two with every address in SAP's definitions.

`sap_oc_manage_formula` returns the runs of a formula in any case, because they say whether it works. It knows the form of
a run, and the export tool returns whatever SAP sends. If the steps are in a run, the tool says how each went while
payload access is off: its status code, method and path, its error and whether it goes on. In place of every other value
stands `[PAYLOAD_ACCESS_DISABLED]`, next to the name of the value. So it does for a part of a body or of what started the
run, whatever its name (`trigger.args.error`), for a text in a field that SAP doesn't publish, and for an answer that
isn't JSON. No change can send the mark back to SAP as a value
([ADR 0008](0008-output-redaction.md#no-mask-is-written-back)). If SAP returns a run without its steps, they can be read
at their own addresses with the export tool and payload access only.

So this server and SAP's have to read the same names in an address. Servers differ in some details: whether
a `;` ends a name, whether a key can have a `/` in it, and how often an address is decoded. An address in
which that matters is refused with `[INVALID_REQUEST]` before any request is made
([`src/core/http/address.ts`](../../src/core/http/address.ts)). That doesn't depend on payload access,
because the masking of secrets goes by the same names ([ADR 0008](0008-output-redaction.md)). No address
that SAP publishes is among them.

Metadata stays available: message processing logs, headers (also those of a traced message), custom header properties,
entry lists, attachment names and sizes, error texts. A header that is named like a secret is there without its value
([ADR 0008](0008-output-redaction.md#values-with-their-name-in-another-field)).

### 2. A caller is offered only what it may use

`MCP_TOOL_VISIBILITY=permitted` (the default) registers each tool as its caller may use it:

- Values of the dispatch argument that the caller may not use are removed from the published
  input schema (the `enum` shrinks). The description ends with
  `Not available to this caller: <values>.`, and the annotations describe what is left: a tool
  whose remaining actions all read is listed with `readOnlyHint: true`.
- A tool with no value left, or whose only access level is out of reach, is not registered.

What a caller may use follows from:

| Limit | Source |
|---|---|
| Highest access level | `MCP_TOOL_PROFILE=read-only` gives read. Otherwise, on HTTP with authentication, the scopes of the caller's token: `sap.read`, `sap.write` or `sap.destructive`. Otherwise everything. |
| Payloads | `MCP_ALLOW_PAYLOAD_ACCESS` |

On HTTP the list is built from the token that opens the session, and in stateless mode from the
token of each request. Tool names, parameter names and result formats do not change; a caller with
every right and payload access sees the same catalogue as before.

`MCP_TOOL_VISIBILITY=all` lists every tool and action for every caller, as before this decision.

### 3. The check per call stays

The tool list is what the model sees. It is not the protection: a client can send any call. Every
call is still classified and checked against the profile, the scopes of **its own request** and the
payload switch, as in ADR 0003.

### 4. Calls to what is not offered are audited

The MCP SDK answers a call to an unregistered tool (JSON-RPC error -32602, "tool not found") or
with an argument outside the published schema (an error result, "invalid arguments") before any
tool code runs. So that such an attempt is
still on record, the server looks at incoming `tools/call` messages and writes an audit record
with `outcome: "denied"`, `offered: false` and the code the per-call check would have given
(`FORBIDDEN_BY_PROFILE`, `INSUFFICIENT_SCOPE`, `PAYLOAD_ACCESS_DISABLED`, or `NOT_OFFERED` when the
request's own token would have allowed the call but the session's list was built for fewer rights, or when
a setting has to turn the tool on).
The observation cannot change how the message is answered.

### 5. Diagnostic tools

Five read-only tools for Cloud Integration answer an operations question in one call with a short,
structured result ([`src/domains/CloudIntegration/tools`](../../src/domains/CloudIntegration/tools)):

| Tool | Answers | Bounds |
|---|---|---|
| `sap_cpi_find_messages_by_business_key` | Which messages belong to this order, document or correlation ID? | 50 messages |
| `sap_cpi_summarize_failures` | What is failing, how often, and why? | 1000 messages analysed, 20 integration flows listed, 10 error texts |
| `sap_cpi_get_process_health` | Is this integration flow deployed and working? | one integration flow |
| `sap_cpi_check_expiring_security_material` | Which certificates and key pairs expire soon? | names and dates only |
| `sap_cpi_get_inbound_access_log` | Who called the tenant, and which calls were refused? | 500 lines, 8 MiB per file |

They read metadata only. Error texts are cut to their first 300 and last 500 characters and access
log lines to 500, and query strings in both are masked. The access log names client addresses and user names, which is
what it is for; give the read scope only to callers who may see them. The access log tool reads a file only after SAP
confirmed its type is `http` (`HTTP` on Cloud Foundry); trace logs, which contain message payloads, are refused. None of
them needs payload access. They page through SAP's collections themselves, so `SAP_MAX_RESULTS` does not cut their
input.

SAP limits the requests per second, and a program that watches several integration flows makes many calls, so
the message tools send few requests. A list of SAP's message log also says how many messages match, and takes the
place of a count. For one integration flow, the first list holds the newest messages in any status. If there are no
more than 200, it answers every question about them. Otherwise SAP is asked for each status, because it documents no
"or" for this list. The [tool reference](../tools.md) says how many requests a call sends, and a test counts them.

### 6. A deployment can be narrowed to the tools it is for

Sections 1 to 3 limit what a caller may do. A deployment often needs far less than that: an agent that
watches integration flows calls a handful of the tools. Every other tool takes room in the model's
context, and it is one more thing that a text in SAP data can ask the model to do.

`MCP_ALLOWED_TOOLS=<tool>[:<action>],…` names what a deployment offers. A tool on its own stands for all
its actions; an action is a value of the tool's `action` parameter.

- **What the list leaves out is not offered**, with `MCP_TOOL_VISIBILITY=all` too: that setting is about
  the caller's rights, the list is about the deployment. Section 2 applies to what is left: the `action`
  values shrink, and the annotations describe what remains.
- **The list only takes away.** It turns on no service, no payload access, no export tool and no other tool that
  a setting has to turn on, and the profile and the caller's scopes still apply to what it names.
- **Resources follow the tools.** Each resource names the tool calls that return the same rows
  (`sameAs`, compared with the requests in the conformance test) and is offered only when the list has one
  of them. Otherwise it would hand out what the list was meant to leave out. Prompts are texts that call
  nothing, so they stay.
- **The check per call comes first**: a call outside the list is refused as `FORBIDDEN_BY_PROFILE`, before
  scopes are looked at, and audited as in section 4.
- **An unknown tool or action stops the start**, and `--check` names it. A typing error would otherwise
  take away a tool without a word. A tool of a service that isn't configured is known and no error.

## Alternatives considered

- **A list of tools that are not offered.** A tool that a later version adds would then be offered by
  itself. The same goes for patterns such as `sap_cpi_*`.
- **Split each `manage_*` tool into a read tool and a write tool.** It gives the same separation,
  but renames or removes tools, and tool names and schemas are the public contract of this server.
  Narrowing the published schema per caller separates reads from writes without a breaking rename.
- **Keep one list and refuse at call time only** (the state before this decision). The refusal
  works, but the model is still offered actions it cannot use.
- **Filter `tools/list` in a custom handler.** The SDK registers that handler itself; replacing it
  means depending on SDK internals. Registering a narrowed schema uses the public API, and the SDK
  then also validates arguments against the narrowed schema.
- **Remove tools that can return secrets.** API keys and other credential fields are masked in every
  result since 2.0.0 (ADR 0008), whichever tool returns them. Removing the tools would also remove
  their metadata actions.
- **Per-tool rules in an API gateway.** Gateways apply policies to the MCP endpoint as a whole and
  would have to parse JSON-RPC bodies to tell tools apart (see [gateways](../gateways.md)). The rules
  belong in the server, where the classification is.

## Consequences

- **Changed defaults (breaking).** Payload calls are refused until `MCP_ALLOW_PAYLOAD_ACCESS=true` is
  set. Callers with less than the destructive scope, and every caller of a read-only deployment,
  get a shorter tool list; a call to something that is no longer listed is answered by the protocol
  layer ("tool not found" or "invalid arguments") instead of `[FORBIDDEN_BY_PROFILE]` or
  `[INSUFFICIENT_SCOPE]`. `MCP_TOOL_VISIBILITY=all` restores the former list and error codes.
- **The list of a session does not grow.** A client that obtains a token with more scopes has to
  open a new session to see the additional actions (in stateless mode the next request is enough).
  A call with the new token to an action that the session does not list is refused and audited as
  `NOT_OFFERED`.
- **`tools/list` differs per caller.** A gateway or client that caches the list must not share it
  between callers with different scopes.
- **What only a tenant can show.** The diagnostic tools follow SAP's published OData API
  definitions bundled in `specs/CloudIntegration`. Two points are outside those definitions: the
  custom header search uses the entity set `MessageProcessingLogCustomHeaderProperties`, which SAP
  documents for the message processing log API but which is not in the bundled definition, and the
  availability of the log file API differs between tenant types. Both fail with SAP's own error
  when the tenant does not offer them. A third point is what the number in a list counts. SAP's documentation
  says [the records of the collection](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md),
  its definition says "retrieved entries". So the number of a full list is only taken when it is larger than the
  list, or when the first list of the same call has shown that. Otherwise the server asks for a count.
  On 2026-12-30 a test tenant on Cloud Foundry answered all three with `scripts/verify-tenant.ts`: the search works, the
  log files are there, and the number counts every match. Another tenant can differ, so these checks stay.
- **The access log of Cloud Foundry has another format**, which SAP doesn't document. A line names a second address in
  parentheses after the first, writes the date as three numbers with the day first, and has no size of the answer. The
  number that SAP gives for a file is that of its entries, and not its size. The tool reads both formats, and a line in
  a third one is returned as it is. If `minStatus` leaves out such lines, a note says how many, because "no refused
  call" would otherwise only mean that no line could be read.
