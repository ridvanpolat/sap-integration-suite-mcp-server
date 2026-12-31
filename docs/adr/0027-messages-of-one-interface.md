# ADR 0027 — The messages of one interface

- Status: Accepted (owner decision of 2026-12-28)
- Related: ADR 0005 (limits towards SAP), ADR 0013 (diagnostic tools), ADR 0015 (published requests), ADR 0016 (structured results), ADR 0026 (list of the messages that ended)

## Context

Several interfaces can share an integration flow: a generic flow that takes every message in, or one that routes them.
`sap_cpi_get_process_health`, `sap_cpi_summarize_failures` and `sap_cpi_find_messages_by_business_key` go by the flow.
For a shared one they return the numbers of all interfaces together. One interface that fails is hidden among others
that work, and one that works looks as bad as the others.

A flow can write into SAP's log what a message is about. SAP documents four values for that:

| Value | How it gets into the log | How SAP filters by it |
|---|---|---|
| Sender | [header `SAP_Sender`](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/headers-and-exchange-properties-provided-by-the-integration-framework-d0fcb09.md) | `$filter=Sender eq '…'` ([query options](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md)) |
| Receiver | header `SAP_Receiver`. If the flow changes it, "all values are added to the receiver field in the message processing log as a comma-separated list", unless the property `SAP_ReceiverOverwrite` is set | `$filter=Receiver eq '…'` |
| Application message type | header `SAP_MessageType` | `$filter=ApplicationMessageType eq '…'` |
| Custom header property | [a script](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/use-custom-header-properties-to-search-for-message-processing-logs-d4b5839.md) | an option of its own next to `$filter`: `filterCustomHeaderProperties='po_number' eq '12345'` |

SAP's [definition](../../specs/CloudIntegration/MessageProcessingLogs.yaml) has the first three as fields of a message
and lets `$filter` compare fields. It doesn't have the option for custom headers, which is on the page about query
options alone. That page shows it for the list of messages. It doesn't mention the number that `/$count` gives.

## Decision

### 1. One optional input, `messageFilter`

The three tools take the same object:

```json
{
  "sender": "SHOP",
  "receiver": "ERP",
  "applicationMessageType": "Orders",
  "customHeader": { "name": "Interface", "value": "ORDERS" }
}
```

Each part is optional, and a message has to fit all that are given. It is one object and not four inputs, because the
search by a business key has inputs for a custom header already, and they mean something else there.

**A mistake must not bring the numbers of the whole flow.** So the object is closed: an unknown name is refused, and so
are an empty object, an empty text and `null`. Other unknown inputs of a tool are dropped without a word, as before.
Therefore every filtered result names in `basis.filtered_by` the parts that it was made with. Whoever misspells
`messageFilter` itself, or calls an older server, finds no such field.

### 2. SAP filters, not the server

The filter is part of every request for messages that a call sends. By sender, receiver and type it takes no more
requests than the same call for a flow with these messages alone. A custom header takes a few more (sections 3 to 5).
What a result counts, names or shows is about messages that fit: the counts by status, the newest error, the last
success and the errors after it, the oldest message in process, the failures with their fingerprints and the messages
with a business key. The deployment is that of the whole flow, and it goes into the verdict as before.

The values are compared exactly, as SAP's log holds them. `ERP` doesn't fit a message with the receiver `ERP,CRM`.

### 3. No result if SAP doesn't filter

- **SAP refuses**: the call fails with SAP's error, and the message names the parts of the filter.
- **SAP returns a message with another sender, receiver or type**: the call fails with `NOT_AVAILABLE`.
- **SAP ignores the option for custom headers.** An OData service may do so with an option that it doesn't know, and
  the messages don't show it. So after the first list of a call that isn't empty, the server asks for the same messages
  with a value that no message has. If SAP returns a message or a number for that, the call fails with `NOT_AVAILABLE`.
  This takes one request.
- **Only the messages from before the window show it**, because none in the window fits: then the numbers of the older
  ones are missing in a health report or a summary of failures, and the rest of it comes, as with any other error about
  them ([ADR 0005](0005-upstream-resilience.md)).

An apostrophe in the name or value of a custom header is refused. SAP doesn't say how to write one in this option, and a
wrong guess would find nothing.

### 4. With a custom header, the list has to say how many messages match

Usually `/$count` helps when a list is full and doesn't tell whether there are more. SAP doesn't document the option for
custom headers there, so the server doesn't send it ([ADR 0015](0015-published-requests-only.md)). It asks for the
list that goes on after the full one: that is empty, or comes with the number of all. If a tenant's lists don't have
that number, the call fails and says so.

### 5. A search by a custom header, and related messages

- A search by a custom header property gets the messages with the key from SAP and applies the flow, the status and the
  time itself. Sender, receiver and type join them. SAP documents one custom header for a query, so for another one in
  `messageFilter` the server reads the properties of each message with the key: one request each, for the latest 50. If
  there are more, the result is marked as incomplete and says so.
- With `includeRelated`, SAP recommends to ask for a correlation ID without other filters. So the server applies the
  filter to what SAP returns, up to 50 messages for an ID, and a note says how many don't fit. For a custom header it
  reads the properties of each message that fits the other parts: one request each, for the first 50. If there are more,
  the result is marked as incomplete and says so. Until 4.1.0 it asked for them together with the messages (`$expand`),
  which SAP doesn't offer for a list ([ADR 0026](0026-listing-ended-messages.md)).

### 6. A note says what such numbers can't show

A message has a sender once the flow has set it. One that failed before that has none, so no filter finds it, and an
interface can look healthy although its messages never get that far. Every filtered result says so in `basis.notes`.
Without the filter, the same call shows them among the messages of the whole flow.

### 7. The list of ended messages has no filter

`sap_cpi_list_ended_messages` returns the sender, the receiver and the type of each message in `untrusted`, next to the
custom headers that the caller names. A program that keeps them can sort them itself.

## Alternatives considered

- **Reading all messages of a flow, and filtering them in the server.** The number of requests would have no limit.
- **SAP's list of custom header properties** (`/MessageProcessingLogCustomHeaderProperties`), which the search by a
  business key uses. An order number has a few messages. An interface can have thousands every day, and SAP documents no
  way to limit this list by time or flow.
- **A check of the custom headers of each message** in place of the second list. It would show the messages of a list to
  be right, but not the number that comes with it.
- **The option for custom headers in `/$count`, with a check of its own.** It may work, but SAP doesn't document it.
- **More than one value for a part, or a comparison by the start of a text.** SAP's page has no example of
  either for this list. A caller with two receivers calls twice.
- **A tool that lists the interfaces of a flow.** Which message belongs to which interface is a decision of the caller.

## Consequences

- The descriptions of three tools get longer, and `tools/list` with them.
- For a flow that writes none of the four values, there is nothing to filter by. The values have to be set early in the
  flow, before the steps that can fail.
- On 2026-12-30 a test tenant on Cloud Foundry confirmed what the filter takes from SAP's documentation: it filters by
  the four values, a list by a custom header comes with the number of all matches, a value that no message has finds
  nothing, and `$skip` works with it. `scripts/verify-tenant.ts` asks another tenant the same.
