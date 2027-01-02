# ADR 0018 — Moving and retrying JMS messages

- Status: Accepted. Changed on 2027-01-01: section 2 goes for both tools. On 2027-01-02: with the same filters
- Related: ADR 0003 (access levels), ADR 0013 (payload access), ADR 0015 (published requests), ADR 0016 (structured results), ADR 0017 (audit records)

## Context

`sap_cpi_manage_messaging_queues` brings the JMS queues of Cloud Integration, with the actions that
`sap_eic_manage_messaging_queues` has for an edge runtime. Both runtimes offer the same operations in SAP's
definitions (`specs/CloudIntegration/MessageStore.yaml` and
`specs/EdgeIntegrationCell/sap-int-eic-message-store-v1.yaml`).

Eight of the ten actions are easy to classify: they read, or they delete. Two are not. `retry_messages` and
`move_messages` delete nothing, but afterwards an integration flow processes business documents again, and a
receiver can get an order twice. The Edge tool has them as `write`. The question is whether that is right, and
the answer has to be the same for both tools.

What SAP says about them:

| Fact | Source |
|---|---|
| The JMS sender adapter retries a failed message by itself, at an interval, and never gives up unless the integration flow is built to. | [JMS sender adapter](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/configure-the-jms-sender-adapter-161791b.md) |
| A message that made a runtime node run out of memory again and again becomes *Blocked*, and only a person starts it again. | the same, and [messages in queues](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/managing-messages-stored-in-queues-6733197.md) |
| Messages moved out of an exclusive queue lose their order. | [messages in queues](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/managing-messages-stored-in-queues-6733197.md) |
| Retrying takes the role of an integration developer or an administrator, deleting that of an administrator. | the same |
| Both requests take message IDs, or filters, or neither. Without either they apply to the whole queue. | SAP's definitions, `MutationSuccess` |

## Decision

### 1. Both actions stay `write`, in both tools

[ADR 0003](0003-tool-access-classification.md) calls destructive what takes something away: deletes, purges,
undeployments, and acknowledgements, after which a message is gone. A retry and a move delete no message. A
retry of a failed message brings forward what the adapter would do anyway. SAP draws the line at the same
place, between the developer who retries and the administrator who deletes.

`write` isn't harmless, and never was: `sap_em_publish_message` is `write` too, and starts whatever listens. An
operator who wants queues to be watched and never touched has three ways to say so: the read-only profile, a
token without the write scope, and `MCP_ALLOWED_TOOLS` with only the reading actions.

### 2. A call says which messages it means

The danger is less in the action than in its reach. A call that leaves out the message ID, because a model
forgot it or misspelled the parameter, would reach the whole queue. So both tools accept exactly one of:

- `jmsMessageId` or `messageIds`,
- filters: `correlationId`, `mplId`, `sender`, `receiver`, `messageType`, `applicationId`, `createdAfter`, `createdBefore`,
- `allMessages: true`.

Anything else is `INVALID_REQUEST`, and nothing is sent. An empty text or list is refused too, because it
could be read as no filter. The audit record names the message IDs, `mplId` and `correlationId`, and shows
`all_messages` for a whole queue.

### 3. The result says what the number means

SAP answers with a count. For IDs and filters it is the number of messages handed over. For a whole queue it is
the number the queue held before the call, whether SAP retried them or not. The result says which one it is,
and a retry that found nothing says that SAP retries failed messages only.

## Alternatives considered

- **`destructive` for both.** Whoever may retry a stuck order could then also delete packages, because scopes
  only grow (ADR 0002). It would also take the two actions of the Edge tool away from callers who have them today.
- **`destructive` for a whole queue, `write` otherwise.** The level would then depend on several arguments.
  `MCP_ALLOWED_TOOLS` and the list of offered actions work on `action` alone and couldn't show it.
  `allMessages: true` gives the same protection against an accident and is visible in every client that asks its
  user before a call.
- **No whole-queue call.** After an outage of a receiver, retrying a whole queue is the normal case.
- **Ask SAP how many messages would be touched, and return that first.** The count can change before the second
  call, and a client that wants it has `get_queue` and `list_messages`.

## Consequences

- The levels of the Edge tool stay as they are.
- The Edge tool follows section 2 in three steps. Since 3.2.1 it sends the filters `correlationId`, `mplId`, `sender` and
  `receiver`, which it dropped before, and refuses empty IDs and filters, and IDs together with filters. Since 4.8.0 a
  call for the whole queue needs `allMessages: true`. Until then one without any limit reached the whole queue. Since
  5.0.0 it has the other four filters as well, and refuses an empty one. One difference stays: an empty value of an older
  filter, next to another limit, is refused in the cloud and left out by the Edge tool, because programs may send it.
- Since 5.0.0 a time before 2010, or one that is more than five minutes ahead, isn't counted as a limit of a move or a
  retry, in both tools. Some programs send the year 1, 1970 or 9999 when they have no time, and a time in the wrong zone
  can be hours ahead. `createdAfter` 1970 or `createdBefore` 9999 leaves the whole queue without anybody saying so.
  `createdBefore` with the present time does count: it leaves out what comes in while somebody decides about a plan. It
  doesn't next to one of the other times, because then it is the end of a period that nobody has given.
- On 2026-12-30 a test tenant gave the broker status, the queues and a list of messages as documented. Moving, retrying
  and deleting have not run against a tenant.
