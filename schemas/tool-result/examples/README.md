# Example results

Calls of five tools with the structured results that they return, for writing a program that calls this server and for
testing it without one. Each file has the name of its `tool`, the `arguments` of the call and the `structuredContent` of
the answer.

| Folder | What it shows |
|---|---|
| `flow-without-errors` | A timer starts the flow, and all of its 48 runs completed. Its exception subprocess ends normally, so `basis.notes` warns that this proves less than it seems |
| `flow-with-errors` | Of 125 messages, 100 completed until noon, 20 failed in the last hour and 5 have been in process for 20 hours |
| `flow-not-deployed` | The flow is saved, and SAP runs no version of it. Three messages have been in `RETRY` for a week: only `older_unfinished` has them, because all other numbers are about the last 24 hours. The summary has the error of the oldest, with the same `fingerprint` as in `flow-with-errors` |
| `document-found` | A failed message, found by an order number, and the message of another flow that belongs to it. Its error has the `fingerprint` that the same error has in `flow-with-errors` |
| `document-not-found` | No message has this number. The notes say why that is no proof that none ran |
| `one-of-two-interfaces` | Orders and payments share a flow. With a `messageFilter` the results are about the orders alone: 30 got through, then 6 failed. `basis.filtered_by` names the parts of the filter that were used |
| `messages-first-page` | The messages that ended from 23:40 on, four on a page. The error texts of two were asked for, so the third failed message has `error_read: false`. `headerNames` names a header, so every message has `custom_headers_read`: one without `custom_headers` didn't set it. `page.next` has the cursor for the rest |
| `messages-last-page` | The rest, read with that cursor. There is no `page.next`, and the next run starts at `summary.covered.to`. The flow of the shop called the one of the last order, so `predecessor_message_guid` of that order names the message before it on the page |

The last two are of `sap_cpi_list_ended_messages`, which is there only with `MCP_ENABLE_MESSAGE_LIST=true`
([Listing every message](../../../docs/operations.md#listing-every-message)).

**None of this comes from an SAP tenant.** The customer `acme`, its flows, numbers and errors are invented, and the
results are what the tools make of a simulated SAP at 2026-01-01T00:00:00Z. A tenant can leave out values that are here.
What can be missing or `null` is in the output schema of each tool (`tools/list`, or [tools.md](../../../docs/tools.md)),
and [Results for programs](../../../docs/operations.md#results-for-programs) explains the common fields.

A minor version can add fields. The files change with the tools: a
[test](../../../tests/regression/example-results.test.ts) compares them, and writes them again with
`npx vitest run tests/regression/example-results.test.ts -u`.
