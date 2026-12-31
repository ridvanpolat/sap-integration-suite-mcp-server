# ADR 0008 — Redaction policy for model-facing output

- Status: Accepted. Changed on 2026-12-31: values whose name stands in another field
- Findings: S6 (OWASP API3)

## Policy

| Data | Returned to the model | Notes |
|---|---|---|
| Business metadata (names, ids, statuses, timestamps, configuration flags) | yes | |
| Fields whose name denotes a credential: `password`, `passwd`, `pwd`, `secret`, `*secret`, `*password`, `*passphrase`, `*token` (except `*tokenurl`/`*tokentype`), `apikey`, `api_key`, `app_key`, `consumerkey`, `privatekey`, `authorization`, `cookie`, `client_secret` | masked as `[REDACTED]` | key-name based, any nesting depth, separators ignored (`oauth.api.secret`) |
| API Management Key-Value Map entry `value` | masked | KVMs are used for secrets; names stay visible. The rule goes for the tool for these maps, for `sap_apim_query_entities` with `expand` and for the export tool |
| Settings of a connector in Open Connectors, where SAP sends the name in `key` and the value in `propertyValue` or `defaultValue` | the value is masked if the name denotes a credential, such as `oauth.api.secret` | the names of the second row, because other answers have the same settings as fields, and those of the next row |
| Externalized parameters of an integration flow in SAP's own form: from `sap_cpi_manage_designtime_artifact` with `configurations`, from the export tool, and wherever `$expand` brings them, which a test tenant refused with status 501 | the value is masked if the name speaks of a secret, such as `db_password`, or if it comes without its name | the same names as in [ADR 0019, section 3](0019-describing-an-integration-flow.md#3-secrets-are-masked-by-name-and-by-form), and `Authorization`. SAP sends the name and the value of a parameter in two fields, `ParameterKey` and `ParameterValue`, so the name of the field says nothing about the value. Any other value is shown as SAP has it, also with a password inside. A value without its name is masked only next to SAP's other fields for a parameter, because a message can have a field called `ParameterValue` as well |
| String parameters of the Partner Directory, where SAP sends the name in `Id` and the value in `Value` | the value is masked if the name speaks of a secret, or if it comes without its name | the names of the row above, because these parameters configure integration flows as well. Binary parameters are shown: they hold files, and whoever reads one needs all of it |
| Custom header properties of a message, where SAP sends the name in `Name` and the value in `Value` | the same | the names of the second row and of the two above, because a script can log any header of a message, such as `Authorization` or `X-API-Key`. A row with the same fields is treated alike, such as the protocol header of a business document |
| Business payloads: message bodies, attachments, stored entries, traced messages | only with `MCP_ALLOW_PAYLOAD_ACCESS=true` | off by default since [ADR 0013](0013-tool-visibility-and-payload-access.md); key-name masking still applies to JSON payloads |
| Upstream error bodies | SAP error message kept; body truncated to 1,000 characters after redaction; HTML pages reduced to their title | |
| Request URLs in errors and logs | method and path; query values replaced by `…` | filter values can contain personal data |
| SAP-sourced free text | returned as data inside JSON; never interpreted as instructions by the server | clients should treat tool output as untrusted; in the structured form this text stands only in `untrusted` ([ADR 0016](0016-structured-results.md)) |

`MCP_REDACT_SECRETS=false` returns raw values; it is an explicit, documented opt-out for
operators whose model deployment is approved for secrets.

Fields can be masked in JSON only. The export tool, which is off by default, returns everything else as SAP sends it.
So the archive of an integration flow, in its format `binary`, has the values of all parameters.

## Consequences

`sap_apim_manage_application` `get_api_key` returns key metadata with the key masked by default
(breaking; opt-out above).
