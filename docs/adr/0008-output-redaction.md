# ADR 0008 — Redaction policy for model-facing output

- Status: Accepted. Changed on 2026-12-31: values with their name in another field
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
the name in the other one decides. One rule in `src/core/redaction.ts` does this for every result, and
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
- **A value without its name is masked** where SAP's answer or the address says that it is one of these, because nobody
  can tell what it holds. That happens after `$select=Value`, and in the export tool for an address that ends with
  `/Value`.
- **Shown in any case** are an empty value, because it is worth knowing that nobody has set a password, a number, a
  boolean, and the binary parameters of a partner. Those hold files, and whoever reads one needs all of it.
- **The description of an integration flow goes by its own rules.** It looks at each value and also finds a credential by
  its form. So it can show an `Authorization` that is just the name of a method.
- **This finds the usual cases, not all.** A password in a header with the name `X-Login` is shown.

Fields can be masked in JSON only. The export tool, which is off by default, returns everything else as SAP sends it.
So the archive of an integration flow, in its format `binary`, has the values of all parameters.

## Consequences

`sap_apim_manage_application` `get_api_key` returns key metadata with the key masked by default
(breaking; opt-out above).
