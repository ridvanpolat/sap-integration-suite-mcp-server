# ADR 0026 — A list of the messages that ended

- Status: Accepted (owner decision of 2026-12-27). How custom headers are read (section 6) changed on 2026-12-30, after
  the first run against a tenant. The message that called this one was added to section 6 on 2026-12-31, and so was that
  the names of secrets are those of every other result
- Related: ADR 0005 (limits towards SAP), ADR 0013 (diagnostic tools, offered tools), ADR 0015 (published requests), ADR 0016 (structured results)

## Context

SAP keeps message processing logs for
[30 days by default](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/archiving-data-bc71f88.md).
A program that wants to know later what ran has to keep the headers of the messages itself: read those of the last 30
days once, and the new ones from time to time. For that it needs a list that misses nothing, with few requests. No tool
gives it one:

- The diagnostic tools answer a question about some messages, 50 at most.
- `sap_cpi_get_message_processing_logs` lists messages by their start and pages with `$skip`. A message that is still in
  process has no end yet, and when a message leaves the list between two pages, `$skip` jumps over another one.
- `sap_export_get` leaves the filter, the order and the paging to the caller, and doesn't say what a page covers.

What SAP documents for the list of messages:

| Fact | Source |
|---|---|
| It can be filtered and sorted by the end (`LogEnd`). `$orderby` takes one property, so nothing orders messages with the same end | [definition](../../specs/CloudIntegration/MessageProcessingLogs.yaml) |
| Times in a filter are UTC. SAP's examples have whole seconds | [query options](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md) |
| One call returns up to 1,000 entries, and a link to the next ones | the same page |
| IDs can only be compared with `eq`, so SAP can't be asked for the messages after an ID | definition |
| `$expand` returns related entities in line. The definition names it for a single message only, and a tenant answered 501 to a list with it | the same page, definition |

## Decision

### 1. A tool of its own, off unless the operator turns it on

`sap_cpi_list_ended_messages` lists the headers of messages by the time they ended. It only reads, and it reads no
payload, no attachment and no trace.

It is there only with `MCP_ENABLE_MESSAGE_LIST=true`. Every other way to read in bulk is off by default (the export
tool), and SAP's API Policy restricts it ([what it says](../sap-api-policy.md#a-program-that-keeps-message-headers)).
`MCP_ALLOWED_TOOLS` can name the tool, but doesn't turn it on: by ADR 0013 that list only takes away. If it names the
tool and the setting is off, the start and `--check` say so.

### 2. By the end, and a message comes again when it ends again

The span of a call is about the end of a message. One that has no end is left out, and comes when it has ended. One that
ends again, for example after a retry, comes again with its new end. So whoever keeps the headers keeps them by message
GUID.

### 3. The server puts the list in order

The order is the end, then the message GUID, the same on every call. SAP can't give it, so the server makes it from what
it can rely on:

- It asks SAP for the messages from a second on, in the order of their end, and for one more than the page takes.
- If SAP has more, the last second of the answer can be incomplete. The page ends before it, and the next page starts
  with it. So **a page ends with a whole second and can be shorter than asked for**, although there are more.
- **If one second alone has more messages than the page takes**, the server reads this second alone and completely, and
  gives its messages out over several pages, by GUID. Each of these pages reads the second again. A second with more than
  5,000 messages is refused, and the error says how to go on without it. For such a second, and only for that, the
  server follows SAP's link to the next 1,000 entries. SAP says how many messages match; if the pages together have
  fewer, or one twice, the call fails instead of returning an incomplete second.
- An answer that isn't in the order that was asked for is refused, because a page made of it could miss messages.

The cursor holds the time span and the place where the next page starts. It names no position in SAP's list, so messages
that come or go between two pages move nothing. The server keeps nothing between two calls.

The messages of a page cost one request, however many they are. Only a second that doesn't fit into a page takes more.
Custom headers and error texts come on top (section 6).

### 4. Every result says which span it covered

`summary.covered` has the span whose messages are out with this page, and `summary.window` the whole span of the list. The
next run starts at `covered.to` of the last page that the caller has kept, whether or not that was the end of the list.
If a page ends within a second, `covered.to` is the start of this second: a message comes twice rather than never.

A result longer than `MCP_MAX_RESULT_BYTES` isn't cut like others. The page gets shorter instead, in both forms alike,
and its cursor and span with it. Only the texts of a message that is too long by itself are shortened. Below 8,192 bytes
there is no room for one message and what stands around it, so the tool refuses to work.

### 5. The last five minutes are left out

SAP doesn't say how soon a message appears in the log with its end. Without `to`, the list ends five minutes before now.
This is an assumption, not a figure by SAP. A caller that names a later `to` gets the messages that SAP has so far, and a
note.

A message can also get an end that lies back: SAP marks one as `ABANDONED` later, when it finds that the processing was
interrupted. Which end it writes isn't documented. So the documentation advises to read the last day again once a day.

### 6. Custom headers and error texts cost one request each

- **Custom header properties** are returned by name, up to 20 names. SAP offers them for one message at a time, so they
  cost one request for each message of the page, whether or not it has any. With `headerNames` a page therefore has 100
  messages at most, so that a call ends within its time at the default rate. `custom_headers_read` says for each
  message whether SAP gave them, because a message without the header would look the same. A value whose name speaks of
  a secret is masked, by the same names as in every other result ([ADR 0008](0008-output-redaction.md)).
- **Sender, receiver and application message type** come with every message, as SAP's log holds them. With them, a
  program that keeps the messages of an integration flow can tell the interfaces on it apart, and this tool needs no
  filter for that ([ADR 0027](0027-messages-of-one-interface.md)).
- **The message that called this one** (`PredecessorMessageGuid`) comes with every message too. Messages with the same
  correlation ID belong together, and this says in which order: without it, nobody can tell whether the first flow or
  the second one called a third. SAP takes the ID from the header `SAP_MessageProcessingLogId` of the call and
  [names the cases](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/using-ids-to-filter-messages-a820752.md)
  in which there is none, such as an aggregator. A caller can write any ID into a header, so it stands in `untrusted`,
  next to the correlation ID (ADR 0016).
- **Error texts** cost one request each, so the caller says for how many messages it wants them (0 to 50, 0 by default).
  They are shortened and get a fingerprint as in `sap_cpi_summarize_failures`. `error_read` says for each message with an
  error whether its text was asked for.
- **If SAP can't give the headers or the error text of one message**, the list isn't lost: the message is marked, and a
  note says it. An error that can pass, such as a rate limit, fails the call, because the same call can be sent again.

Until 4.1.0 the tool asked for the custom headers together with the list (`$expand=CustomHeaderProperties`). SAP documents
the option in general, so this had seemed to be allowed. A tenant answered 501, and every call with `headerNames` failed.
Asked for one message at a time, the same tenant gave them.

### 7. No receiver for External Logging

SAP's own way to keep messages is [External Logging](../sap-api-policy.md#saps-own-ways): SAP sends the logs to a system
of the customer. A receiver would need an address that SAP can reach, and a store. This server has neither, and doesn't
get them for this.

## Alternatives considered

- **`$skip` or SAP's next link from page to page.** Both count entries. If a message leaves the list between two pages,
  because it ended again, the next page starts one entry too late, and nobody notices.
- **`$orderby=LogEnd,MessageGuid`.** SAP's definition names no such order.
- **By the start.** A message that takes hours would have to be looked for again and again, or be missed.
- **A fingerprint without the text.** It is made of the text, so it costs the same request.
- **SAP's list of custom header properties** (`/MessageProcessingLogCustomHeaderProperties`), which the search by a
  business key uses. One request brings the values of many messages. But SAP documents no way to limit this list to a
  time, so every page would have to read those of the last 30 days.
- **On by default, because it only reads headers.** Every other tool answers a question with a limited list. This one is
  made to go on to the end.
- **The export tool with a second format.** Its caller names a path. Here the server has to know what it reads, to put it
  in order.

## Consequences

- `tools/list` doesn't change unless the setting is on.
- `page.next` of a structured result can hold a `cursor` in place of `skip`. The
  [schema](../../schemas/tool-result/v1.json) of all results is wider by that.
- A caller that asks for 1,000 messages gets 999 at most when there are more, and fewer if the last second had many.
- A test tenant on Cloud Foundry sorted and filtered by the end as documented on 2026-12-30. All 83 messages that were
  looked at had an end, in the statuses `COMPLETED`, `FAILED`, `RETRY`, `CANCELLED` and `DISCARDED`. So the list has a
  message that is being retried, and has it again once it has ended again.
- Still open: how soon a message appears, and which end an abandoned one has. This tool hasn't asked a tenant for the
  message that called another one yet. SAP's definition has it among the properties that a list can be asked for.
