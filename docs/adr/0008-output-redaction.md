# ADR 0008 — Redaction policy for model-facing output

- Status: Accepted. Changed on 2026-12-31: values with their name in another field, and no mask is written back; on
  2027-01-01: the export tool returns data as JSON only; on 2027-01-02: the mark of data that needs payload access isn't
  written back either
- Findings: S6 (OWASP API3)

## Policy

| Data | Returned to the model | Notes |
|---|---|---|
| Business metadata (names, ids, statuses, timestamps, configuration flags) | yes | |
| Fields whose name denotes a credential: `password`, `passwd`, `pwd`, `secret`, `*secret`, `*password`, `*passphrase`, `*token` (except `*tokenurl`/`*tokentype`), `apikey`, `api_key`, `app_key`, `consumerkey`, `privatekey`, `authorization`, `cookie`, `client_secret` | masked as `[REDACTED]` | key-name based, any nesting depth, separators ignored (`oauth.api.secret`) |
| API Management Key-Value Map entry `value` | masked | KVMs are used for secrets; names stay visible. The rule goes for the tool for these maps, for `sap_apim_query_entities` with `expand` and for the export tool |
| Values whose name SAP sends in another field, such as parameters, headers and settings | the value is masked if the name speaks of a secret, or if it comes without its name | [the rule for them](#values-with-their-name-in-another-field) |
| Business payloads: message bodies, attachments, stored entries, traced messages | only with `MCP_ALLOW_PAYLOAD_ACCESS=true` | off by default since [ADR 0013](0013-tool-visibility-and-payload-access.md); key-name masking still applies to JSON payloads |
| Upstream error bodies | SAP error message kept; body truncated to 1,000 characters after redaction; HTML pages reduced to their title | |
| Request URLs in errors and logs | method and path; query values replaced by `…` | filter values can contain personal data |
| SAP-sourced free text | returned as data inside JSON; never interpreted as instructions by the server | clients should treat tool output as untrusted; in the structured form this text stands only in `untrusted` ([ADR 0016](0016-structured-results.md)) |

`MCP_REDACT_SECRETS=false` returns raw values; it is an explicit, documented opt-out for
operators whose model deployment is approved for secrets.

### Values with their name in another field

SAP sends many things as a name and a value in two fields. The name of the field with the value says nothing there, so
the name in the other one decides. One rule in `src/core/redaction.ts` does this for all that SAP says itself, and
`tests/conformance/named-values.test.ts` compares it with every object in SAP's definitions:

| What | Name | Value |
|---|---|---|
| Externalized parameters of an integration flow | `ParameterKey` | `ParameterValue` |
| String parameters of the Partner Directory | `Id`, next to `Pid` | `Value` |
| Custom header properties of a message, headers of a stored or a traced message, exchange properties, properties of attachments and run steps, attributes of adapters, protocol headers of business documents, tags of a package, parameters of a job | `Name` | `Value` |
| Custom parameters of OAuth2 client credentials | `Key` | `Value` |
| Runtime parameters of the Edge Integration Cell | `ID` | `Value` |
| Properties of endpoints, attributes of applications and additional properties of products in API Management | `name` | `value` |
| Settings of a connector and values of a formula's step in Open Connectors | `key` | `propertyValue`, `defaultValue` or `value` |

- **The names** are those of [ADR 0019, section 3](0019-describing-an-integration-flow.md#3-secrets-are-masked-by-name-and-by-form),
  those that end with `Authorization`, and those of a field in the table above. The last don't count for a parameter of a
  flow or a partner: one with the name `private_key` or `credential` has the alias of what SAP keeps in its own store.
- **A value without its name is masked** where SAP's type or the address says that it is one of these, because nobody can
  tell what it holds. That happens after `$select=Value`, and in the export tool for an address that ends with `/Value`.
  The Edge Integration Cell has types of its own for dates, durations and log levels, and those are shown.
- **Shown in any case** are numbers and booleans, the binary parameters of a partner, which hold files that are of use
  only as a whole, and an empty value, because it is worth knowing that nobody has set a password.
- **How a step of a formula went is shown**, whatever the step is called: its status code, its method and path, its
  error and whether it goes on. Open Connectors puts the name of the step in front of each name, as in
  `getToken.response.code`. Otherwise nobody would see why a step with such a name fails. Since 5.0 whatever else a step
  has sent and received needs payload access ([ADR 0013](0013-tool-visibility-and-payload-access.md)).
- **In the body of a message, a `Value` or `value` next to a name is shown.** The form of a body isn't SAP's, so the two
  can mean anything, and what is masked in a message that has just left its queue is lost. The names of its own fields
  count, and so do the pairs that only SAP has: `ParameterKey` with `ParameterValue`, and `key` with `propertyValue` or
  `defaultValue`.
- **The description of an integration flow goes by its own rules.** It looks at each value and also finds a credential by
  its form. So it can show an `Authorization` that is just the name of a method.
- **This finds the usual cases, not all.** A password in a header with the name `X-Login` is shown.

### The export tool returns data as JSON only

Fields can be masked in JSON only. The export tool, which is off by default, also has a format `binary`, and its caller
can ask SAP for XML or for the text of a single value. Up to 4.7.0 it returned all of these as SAP sent them, so every
secret could be read that way. While masking is on, it now refuses data in another form than JSON with
`[INVALID_REQUEST]`, in both of its formats:

| What | For example |
|---|---|
| JSON in the format `binary` | `…/StringParameters` |
| XML | `…/Configurations` with `$format=xml`, which SAP offers for the parameters of an integration flow |
| The text of a single value | `…/StringParameters(Pid='acme',Id='db_password')/Value/$value`. While payload access is off, it's refused before, because SAP publishes no such address ([ADR 0013](0013-tool-visibility-and-payload-access.md)) |

What is no data is returned as SAP sends it, because it is of use only as a whole or holds no secret:

- archives of artifacts and packages, files in them, and every other answer that is no text. So the archive of an
  integration flow has the values of all parameters
- payloads, which have a switch of their own ([ADR 0013](0013-tool-visibility-and-payload-access.md))
- the binary parameters of a partner. They hold files, such as a mapping, and aren't masked in JSON either
- error texts, certificates, public keys and the size of a keystore, and also `$count` and `$metadata`

One of these that SAP sends with the type of JSON is masked like any other JSON in the format `json`, and not in
`binary`. With another type it is returned as it is, also if it is JSON, for example the body of a JMS message.

SAP gives some data in JSON another type, too, for example a download of Open Connectors. In the format `json` it stays
a text, and the secrets in it are masked. The text is written anew for that, so spaces and very long numbers can differ.
A single value is refused whatever it looks like, also if it is JSON itself: a key can be, and nothing in it is called a
secret.

`tests/conformance/published-requests.test.ts` compares this list with every address that ends with `/$value` in SAP's
definitions. For all other addresses, what SAP answers decides, since an address doesn't say what comes back: SAP sends
a file from some that don't end with `/$value`. So the request is sent, and only its result is withheld. Such a file is
returned in the format `binary` only. In the format `json` it was garbled before, and is refused now.

### No mask is written back

An agent that reads a value and saves it somewhere else, or sends an object back with one change, would put `[REDACTED]`
in place of the secret, and SAP would report a success. So a change with these characters as a value is refused with
`[INVALID_REQUEST]` before anything is sent, and so is the plan for it. That goes for every tool, for a value at any
depth, and for one in a text that is JSON itself. A text that only mentions the mark is sent. `MCP_REDACT_SECRETS=false`
doesn't turn this off, because plans are masked all the same. For the content of artifacts,
[ADR 0023](0023-changing-the-content-of-artifacts.md) refuses the mark anywhere in a text.

`[PAYLOAD_ACCESS_DISABLED]` is refused in the same way, also while payload access is on. It stands for what a step of a
formula has sent and received ([ADR 0013](0013-tool-visibility-and-payload-access.md)), and a formula that is started
with it would work with these characters.

## Consequences

`sap_apim_manage_application` `get_api_key` returns key metadata with the key masked by default
(breaking; opt-out above).
