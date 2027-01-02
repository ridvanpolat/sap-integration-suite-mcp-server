# ADR 0016 — Structured results

- Status: Accepted (the format of fingerprints added to section 1 on 2026-12-27, and a `cursor` in `page.next`; new
  rules for fingerprints in [ADR 0029](0029-codes-in-error-fingerprints.md))
- Related: ADR 0007 (error model), ADR 0008 (redaction), ADR 0012 (published schemas), ADR 0013
  (diagnostic tools)

## Context

Until 3.1 every result was one block of text: JSON, sometimes followed by a note. That is fine for a
model that reads it, and awkward for a program that calls the server:

- It had to cut the note off before it could parse the JSON. A result above `MCP_MAX_RESULT_BYTES` was
  cut anywhere in the text and couldn't be parsed at all.
- An error had a stable code, but nothing said whether the same call can work later, or whether it is
  safe to send again.
- Text that other people wrote (error texts, names, header values, log lines) stood between the server's
  own statements. Whoever wants to keep instructions hidden in such text away from a model couldn't tell
  the two apart.
- Nothing in a result said which deployment it came from. A caller with one server per SAP tenant had to
  trust that it had asked the right one.

MCP has a second form for results: `structuredContent`, a JSON object, which a tool can describe with an
`outputSchema`. The [specification](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
says that a tool with structured content should also return it as text, and leaves open which form a client
gives to the model. A client that passes on both makes every result cost twice.

### What clients do with both forms

Read on 2026-12-24 in the source or the documentation of each client. Where only its users or its staff
report it in a forum or an issue, the table says so.

| Client | The model gets | Source |
|---|---|---|
| VS Code (GitHub Copilot) | structured form only, also for errors | [source](https://github.com/microsoft/vscode/blob/main/src/vs/workbench/contrib/mcp/common/mcpLanguageModelToolContribution.ts) |
| Claude Code | structured form only (reported by users); for errors the text | [issue](https://github.com/anthropics/claude-code/issues/79944), [documentation](https://code.claude.com/docs/en/mcp) |
| Microsoft Agent Framework (Python) | structured form only, unless configured otherwise | [source](https://github.com/microsoft/agent-framework/blob/main/python/packages/core/agent_framework/_mcp.py) |
| OpenAI Agents SDK | text only, unless configured otherwise | [source](https://github.com/openai/openai-agents-python/blob/main/src/agents/mcp/server.py) |
| Gemini CLI | text only | [source](https://github.com/google-gemini/gemini-cli/blob/main/packages/core/src/tools/mcp-tool.ts) |
| Cursor | text only (reported by staff) | [forum](https://forum.cursor.com/t/167346) |
| LangChain (Python) | text; the application gets the structured form | [documentation](https://docs.langchain.com/oss/python/langchain/mcp/tools) |
| ChatGPT | both, as documented; in a user's test of the desktop app the structured form only | [documentation](https://developers.openai.com/apps-sdk/reference), [forum](https://forum.cursor.com/t/167346) |

Two things follow. **Each form has to stand alone**, because all but one of these clients drop one of the
two, and which one differs: a warning that is only in the text never reaches the model in VS Code. And
**one common client is documented to pass on both**, so the structured form isn't free for everybody.

## Decision

### 1. Two forms, each complete

The text block stays as it is in 3.x. Next to it, a result can carry `structuredContent` with the same
content under stable names:

| Field | Meaning |
|---|---|
| `source` | `customer`, `tenant` and `landscape` of the deployment, as far as they are set |
| `items` or `item` | What was found: a list, or one thing |
| `page` | For a list: `truncated` (something is missing), `returned`, `total` if known, and `next`, the arguments that get the next page from the same call: a `skip`, or a `cursor` ([ADR 0026](0026-listing-ended-messages.md)) |
| `summary`, `basis` | Figures about the whole result, and what they rest on |
| `untrusted` | Text by other people or systems, see section 2 |

Names are written in snake case. Times are ISO 8601 in UTC. A field without a value is left out; `null` is
used only where the tool can't give a number and says why. New fields can appear in a minor version, so the
published schemas don't forbid others.

A value that programs keep, to compare it with a later one, stands next to the name of its rules:
`content_hash_format` ([content-hash.md](../content-hash.md)) and `fingerprint_format`, which is
`error-fingerprint/v2`. Otherwise a known error would stop matching without a sign when the rules change. Other rules
get another name, and come with a major version only, as in 5.0.0
([ADR 0029](0029-codes-in-error-fingerprints.md)).

The JSON Schema of the envelope is [`schemas/tool-result/v1.json`](../../schemas/tool-result/v1.json).

### 2. Text by others stands in `untrusted`

Whatever somebody else can write is found only inside an object named `untrusted`: error texts, names and
IDs of integration flows, aliases, user names, header values, business keys, correlation IDs, log lines.
A program can drop these objects, or hand them to a model marked as data.

Outside `untrusted` stand numbers, times that the server converted, fingerprints it computed and its own
words. Two kinds of text from SAP are there as well, because SAP's runtime writes them and not a person:
message GUIDs and status codes. The server checks their form (one word; a code in capitals) and leaves out
what doesn't match.

An error message of this server stands in `message`. One that repeats words of SAP or of the caller stands
in `untrusted.message`: what a caller sends can be copied from SAP as well. If this server has something to say about
such an error, for example that SAP may have carried out a change all the same, that stands in `advice`.

The marking doesn't make hostile text harmless. It lets the client treat it as data.

### 3. Errors say whether to try again

Every error result of every tool carries `error_code` (ADR 0007), `retryable`, `source` and the message.
The `[CODE]` text stays.

`retryable` is true when the same call can work later without a change and is safe to send again:

| Call | Retryable |
|---|---|
| One that reads | Rate and concurrency limits, an open circuit, a timeout, a network error, SAP's answers 429, 502, 503 and 504 |
| One that changes something | The same failures, but only if SAP carried out no change: the request never left the server, or SAP refused it with 429 |

A change that timed out may have happened, so it isn't retryable; look first. Nor is one whose approval is used up (ADR
0021), because the same approval counts once. `retry_after_seconds` is there when the server knows it: from SAP's
`Retry-After`, its own rate limit or the pause of an open circuit.

Arguments that don't fit a tool's input schema get `INVALID_REQUEST` in the structured form; the text of
that error has no code, as before. A call to a tool that isn't offered has no result at all: MCP answers it
with a JSON-RPC error.

### 4. Diagnostic tools and new tools declare an output schema

The five diagnostic tools publish an `outputSchema` with their own fields, and every tool added from now on
does the same. The schema describes the result and the error, because the specification makes no exception
for errors and [at least one client](https://forum.cursor.com/t/160503) validates them too. Values that come
from SAP are brought into the declared type first; one that can't be is left out, so a surprising answer
never fails the call.

### 5. The other tools follow on request

`MCP_STRUCTURED_RESULTS` decides which results have the structured form:

| Value | Structured |
|---|---|
| `declared` (default) | Tools that declare an output schema, and the errors of every tool |
| `all` | Every tool. The others use one common shape: `items[].untrusted` or `item.untrusted` holds what SAP returned, under SAP's names and with secrets masked as in the text |
| `off` | Nothing, as in 3.1 |

The common shape isn't the default because of the last row of the table above: raw rows are the longest
results of this server, and a client that passes on both forms would pay for them twice. The five declared
results are short. An operator who knows the client can switch.

With `all`, `tools/list` doesn't change: the common shape is the same for every tool, so its schema is in
the repository instead of being repeated for each one. `sap_export_get` keeps its own format, which is
made for programs; only its errors are structured.

### 6. Each form is cut by itself, between entries

`MCP_MAX_RESULT_BYTES` limits the text and the structured form separately, and what is left of a longer
result is always valid JSON:

- A list loses whole entries from its end. Its first entry is shortened only when it doesn't fit alone.
- Figures, codes and short texts stay. Long texts keep their start, with a mark that says how much is missing.
- The note after the text says that something is missing, and `page.truncated` does in the structured form.

A tool that declares a schema keeps every field of it. When a few words of each long text are too much for the limit,
`…` is all that is left of some. Below 2 KB, a result can still take more than the limit.

## Alternatives considered

- **Structured content only, with a short text.** Clients that show the text only would lose the data, and
  so would every program written against 3.x.
- **The text as a copy of the structured form**, as the specification suggests. It would change the text of
  3.x, which programs parse today.
- **Structured results for every tool by default.** See section 5. It becomes possible once it is clear that
  no common client passes on both forms.
- **Marking text by others in the text block as well.** The text block would change for every client.
- **The raw rows under SAP's names, outside `untrusted`.** Rows hold names, descriptions and error texts
  next to codes and dates, and SAP's definitions don't say which field a person fills in.

## Consequences

- `tools/list` changes: five tools have an `outputSchema`. With all six services the list grows from 63 to
  77 KB. Clients that show the structured form to the model now show the fields above for these tools instead
  of the 3.1 text.
- A client library with validation checks these results against the schema. The tests do the same for every
  structured result of every tool, with a strict copy of the schema that allows no undeclared field.
- The field names are part of the public contract from 3.2.0 on.
- A result can take up to twice `MCP_MAX_RESULT_BYTES` on the wire.
