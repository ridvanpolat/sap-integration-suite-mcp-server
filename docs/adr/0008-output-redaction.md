# ADR 0008 — Redaction policy for model-facing output

- Status: Accepted
- Findings: S6 (OWASP API3)

## Policy

| Data | Returned to the model | Notes |
|---|---|---|
| Business metadata (names, ids, statuses, timestamps, configuration flags) | yes | |
| Fields whose name denotes a credential: `password`, `passwd`, `pwd`, `secret`, `*secret`, `*password`, `*passphrase`, `*token` (except `*tokenurl`/`*tokentype`), `apikey`, `api_key`, `app_key`, `consumerkey`, `privatekey`, `authorization`, `cookie`, `client_secret` | masked as `[REDACTED]` | key-name based, any nesting depth, separators ignored (`oauth.api.secret`) |
| API Management Key-Value Map entry `value` | masked | KVMs are used for secrets; names stay visible |
| Business payloads: message bodies, attachments, stored entries, traced messages | only with `MCP_ALLOW_PAYLOAD_ACCESS=true` | off by default since [ADR 0013](0013-tool-visibility-and-payload-access.md); key-name masking still applies to JSON payloads |
| Upstream error bodies | SAP error message kept; body truncated to 1,000 characters after redaction; HTML pages reduced to their title | |
| Request URLs in errors and logs | method and path; query values replaced by `…` | filter values can contain personal data |
| SAP-sourced free text | returned as data inside JSON; never interpreted as instructions by the server | clients should treat tool output as untrusted; in the structured form this text stands only in `untrusted` ([ADR 0016](0016-structured-results.md)) |

`MCP_REDACT_SECRETS=false` returns raw values; it is an explicit, documented opt-out for
operators whose model deployment is approved for secrets.

## Consequences

`sap_apim_manage_application` `get_api_key` returns key metadata with the key masked by default
(breaking; opt-out above).
