# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed

- **The steps for Microsoft Entra ID** in [docs/gateways.md](docs/gateways.md), after a trial with Entra ID. The
  application ID URI is the address of the server now: with another one, Entra refuses an MCP client that signs in by
  itself. An app role has this URI in front of its value: Entra refuses a role that has the value of a scope. The server
  took both before.
  *Migrate*: nothing. A set-up with `api://<application id>` keeps working for services and device codes.

## [5.0.1] - 2027-01-02

For servers that show the content of artifacts to clients (`MCP_ALLOW_CONTENT_READS=true`, off by default). A script
could keep such a server busy for a long time, see *Security* below. Nothing else changes.

### Security

- **A script no longer keeps the server busy.** `sap_cpi_read_artifact_content` masks secrets in the files that it
  shows. From 4.1.0 to 5.0.0 that could take time and memory with the square of the length of a file, if a value had
  very many blanks in it, or if many texts with a secret were added to each other. 80,000 characters could take more
  than ten seconds and half a gigabyte of memory, and a file can have a million. In this time the server answers nobody,
  and it can run out of memory. Now a million characters take less than half a second. What is masked stays the same.

  The tool is off by default. Somebody has to save such a file in the tenant, and a client has to read it. Since 4.4.0,
  `sap_cpi_check_artifact` masks SAP's answers in the same way, but in pieces of at most 20,000 characters. Such a piece
  could take two seconds.
  *Migrate*: nothing. If you can't update yet, turn the first tool off with `MCP_ALLOW_CONTENT_READS=false`.

## [5.0.0] - 2027-01-02

For programs that recognise errors by their fingerprint, and for whoever moves or retries messages in queues. A
fingerprint keeps the codes of an error now, so the ones that were stored before don't match any more. That is why this
is a major version. A retry in a queue of an edge runtime can be limited to the time of an outage. A time such as 1970
no longer lets a whole queue through, and a day that doesn't exist is refused. The release also closes a gap: some
payloads were returned although payload access was off. That one is under *Security* below.

No tool, parameter or field is removed or renamed. A snapshot of `tools/list` differs in
`sap_eic_manage_messaging_queues`, which has four more arguments, and in the format of fingerprints in the output
schemas of four tools.

### Added

- **More filters for the queues of an edge runtime**: `list_messages`, `move_messages` and `retry_messages` of
  `sap_eic_manage_messaging_queues` also take `messageType`, `applicationId`, `createdAfter` and `createdBefore`, as
  `sap_cpi_manage_messaging_queues` does. So a retry can be limited to the messages that came in during an outage. The
  times need a zone, for example `2026-12-24T08:00:00Z`; the server sends them to SAP in milliseconds
  ([ADR 0018](docs/adr/0018-moving-and-retrying-jms-messages.md#2-a-call-says-which-messages-it-means)).
  An empty one is refused.
  *Migrate*: a call that already has one of these arguments is limited by it now. Until 4.8.0 the server left them out
  without a word. `tools/list` shows four more arguments of this tool.

### Fixed

- **A day that doesn't exist is refused**: a time such as `2026-11-31T23:59:59Z` was read as 1 December. Then a report, a
  list or a retry in a queue had another limit than the call said. Such a call ends with `[INVALID_REQUEST]` now, and
  nothing is sent to SAP. This goes for `createdAfter` and `createdBefore` of the tools for queues, and for `from` and
  `to` of the tools for Cloud Integration. `sap_oc_get_usage_analytics` still sends its times as they are.
  *Migrate*: nothing, unless a program sends such days.
- **A time that can leave a whole queue is no limit**: some programs send the year 1, 1970 or 9999 when they have no time.
  For a move or a retry that left every message of the queue, without `allMessages: true`. So
  `sap_cpi_manage_messaging_queues` and `sap_eic_manage_messaging_queues` no longer count a time before 2010, or one that
  is more than five minutes ahead, as a limit. A move or a retry without another one ends with `[INVALID_REQUEST]`, and
  nothing is sent. `createdBefore` with the present time is a limit, but not next to such a time. Next to another limit,
  and in a list, all of them are sent as they are.
  *Migrate*: leave the argument out, and say `allMessages: true` if the whole queue is meant.

### Changed

- **The fingerprint of an error keeps its codes** (`error-fingerprint/v2`): two errors that differ in a status or in
  another code have different fingerprints now, for example `statusCode: 401` and `statusCode: 503`. Before, every number
  was left out. The words in a name made of words and numbers, such as `IF0012_Order_Outbound`, count as well. Texts that
  differ only in a list of items, a hexadecimal ID, a `Request ID`, an IBAN, an IPv6 address, a duration or a date in
  German or Turkish are one error now ([ADR 0029](docs/adr/0029-codes-in-error-fingerprints.md)).
  *Migrate*: fingerprints that you stored are of the format `error-fingerprint/v1` and don't match any more. They can't be
  converted, because one of them can stand for several errors. Keep `fingerprint_format` with every fingerprint, and store
  the new one when the error occurs again. In the output schemas `fingerprint_format` is now `error-fingerprint/v2`.
  `sap_cpi_summarize_failures` can list more errors of an integration flow than before.

### Security

- **Payloads in SAP's JSON are returned only if that is allowed.** Since 3.0.0 the server returns payloads only with
  `MCP_ALLOW_PAYLOAD_ACCESS=true`
  ([ADR 0013](docs/adr/0013-tool-visibility-and-payload-access.md#1-payload-access-is-off-by-default)). Up to 4.8.0 some
  of them were returned without it, because SAP has them in its JSON and not as a raw value:
  - **What the steps of a formula in Open Connectors have sent and received**, with the bodies, if SAP has it in a run:
    by `sap_oc_manage_formula` (`get_execution`, `list_executions` and `execute`) and by `sap_export_get`.
  - **The exchange properties of a traced message**, one of which can hold the whole body: by `sap_cpi_query_entities`,
    `sap_cpi_get_entity`, `sap_eic_query_entities` and `sap_eic_get_message_processing_logs` with a link to them in
    `expand`, and by `sap_export_get`. SAP records them only while the log level of an integration flow is *Trace*, and
    deletes them after 60 minutes.
  - **The events of a connector**, with the records of the other system: by `sap_export_get`.

  The caller needed access to the server, and `sap.read` was enough, except for `execute`. Secrets in these answers were
  masked by their names, as everywhere. `sap_export_get` is off by default. None of this has been tried on a tenant.

  Without payload access, `sap_export_get` now ends with `[PAYLOAD_ACCESS_DISABLED]` for all of these, and for a
  `/$value` behind a name that has none in SAP's definitions, because nobody can tell what it returns. The other tools
  don't follow a link to exchange properties. `sap_oc_manage_formula` still shows the runs. If SAP returns their steps
  with them, it says how each went: its status code, method and path, its error and whether it goes on. In place of
  whatever else a step has sent and received stands `[PAYLOAD_ACCESS_DISABLED]`. A change that has this mark as a value
  is refused, as one with `[REDACTED]` is.
  *Migrate*: read a single field as JSON, without `/$value` at the end, and the runs of a formula with
  `sap_oc_manage_formula`. If a program needs the rest, set `MCP_ALLOW_PAYLOAD_ACCESS=true`, which allows message bodies
  in every tool. A single value as a text also needs `MCP_REDACT_SECRETS=false`, as in 4.8.0.

## [4.8.0] - 2027-01-01

For whoever looks into failed messages, uses the export tool or moves messages in the queues of an edge runtime. A
summary of failures says why SAP still tries the oldest message again. Two kinds of calls that worked before are refused
now: data from the export tool in a form in which secrets can't be masked, and a whole queue of an edge runtime that
moves without the caller saying so. The release also closes a gap in the export tool, which is off by default. That one
is under *Security* below.

No tool, parameter or field is removed or renamed. A snapshot of `tools/list` differs in `sap_cpi_summarize_failures`,
`sap_eic_manage_messaging_queues` and, if it is on, `sap_export_get`.

### Added

- **Why SAP still tries an old message again**: SAP can try a message again for days. If it started before the window,
  it is in none of the numbers of `sap_cpi_summarize_failures`. So far the summary said how many there are and which one
  is the oldest. Now it also has the error text of the oldest with its fingerprint, in `older_unfinished.retry.oldest`:
  `untrusted.error`, `fingerprint` and `fingerprint_format` (in the text `error`, `fingerprint` and `fingerprintFormat`
  in `olderUnfinished.retry.oldest`; [runbook](docs/operations.md#what-the-message-diagnostics-rest-on)).
  *Migrate*: nothing. A summary sends one more request if there is such a message. With `errorSamples: 0` it reads no
  error text and sends as many requests as before. The output schema has the new fields and two descriptions differ, so
  a snapshot of `tools/list` does, too.

### Changed

- **The export tool returns data as JSON only while secrets are masked**: they are masked by the names of their fields,
  and only JSON has those. So `sap_export_get`, which is off by default, returned them unmasked in the format `binary`,
  in XML (`$format=xml`) and as the text of a single value (`…/Value/$value`), as the README said. Such a call ends with
  `[INVALID_REQUEST]` now, and the error says how to ask instead
  ([ADR 0008](docs/adr/0008-output-redaction.md#the-export-tool-returns-data-as-json-only)).
  *Migrate*: ask for data with `format: json`, without `/$value` at the end of the path and without `$format`. Archives
  and other files, binary parameters of a partner, payloads, error texts, certificates, public keys, `$count` and
  `$metadata` are returned as before. Only a file at an address that doesn't end with `/$value` needs `format: binary`
  now: with `json` it came garbled. JSON that SAP gives another type, such as the values of the steps of a formula in
  Open Connectors, is still a text in `data`, with its secrets masked. It is written anew for that, so spaces and very
  long numbers can differ. With `MCP_REDACT_SECRETS=false` nothing changes. The description of the argument `format`
  differs in `tools/list`.
- **Moving or retrying a whole queue of an edge runtime has to be said**: `move_messages` and `retry_messages` of
  `sap_eic_manage_messaging_queues` without a message ID or a filter reached every message of the queue, also if the
  caller had only forgotten to name one. Then an integration flow processes business documents again. Such a call ends
  with `[INVALID_REQUEST]` now, and nothing is sent, as in `sap_cpi_manage_messaging_queues`
  ([ADR 0018](docs/adr/0018-moving-and-retrying-jms-messages.md#2-a-call-says-which-messages-it-means)).
  *Migrate*: add the new argument `allMessages: true` if the whole queue is meant. 4.7.0 ignores it, so a program can send
  it before the update. Calls with IDs or filters work as before, and one of spaces only counts as none. Audit records
  of agent calls show `targets.all_messages`, as for the other tool.

### Security

- **The export tool returns payloads only if that is allowed, however their address is written.** Since 3.0.0,
  `sap_export_get` returns payloads only with `MCP_ALLOW_PAYLOAD_ACCESS=true`
  ([ADR 0013](docs/adr/0013-tool-visibility-and-payload-access.md)). It knows the ones in SAP's definitions by the names
  in their addresses, and some addresses got past that check:
  - SAP's links from another object. They lead to the payloads and acknowledgements of a B2B document, such as
    `/BusinessDocuments('…')/SenderFunctionalAcknowledgement/$value`, and to the entries of a data store
    (`/DataStores(…)/Entries(…)/$value`).
  - a name behind that of its container, as in `/Container.MessageStoreEntries('…')/$value`. OData servers such as Apache
    Olingo 2 take that.
  - addresses that can be read in more than one way, such as `…/$value;v=1`, `…/$value/x/..;v=1` or one with a slash
    inside of a key, if SAP's server reads the address of a payload in them. Such an address also got past the masking
    of secrets in 4.6.0 and 4.7.0 (`/StringParameters;v=1(…)/Value`), and with `..;` it could lead out of the services
    that the tool is limited to.

  This concerns servers with `MCP_ENABLE_EXPORT_TOOL=true`, which is off by default. The caller needed access to the
  server, and `sap.read` was enough. The links are in SAP's definitions. None of these addresses has been tried on a
  tenant.
  *Migrate*: a program that reads a payload behind such a link or name needs `MCP_ALLOW_PAYLOAD_ACCESS=true` now, and gets
  `[PAYLOAD_ACCESS_DISABLED]` otherwise. An address with an escaped slash, with a `/` inside of a key, or with a character
  such as `;` or `%25` outside of one ends with `[INVALID_REQUEST]`, whatever is allowed. No address that SAP publishes
  has one of these there. Audit records have shown the path of each call of this tool since 3.2.0, in `targets.path`.

## [4.7.0] - 2027-01-01

For whoever keeps the fingerprints of errors, for example in tickets. The search for a document by its business key
returns them now as well, so a known error is recognised there without another call.

No tool, parameter or field is removed or renamed.

### Added

- **The fingerprint of an error in the search by a business key**: with `includeRelated`,
  `sap_cpi_find_messages_by_business_key` returns `fingerprint` and `fingerprint_format` (in the text
  `fingerprintFormat`) next to the error text of a message, also of a related one. They are the same as in
  `sap_cpi_summarize_failures`, `sap_cpi_get_process_health` and `sap_cpi_list_ended_messages`. So whoever keeps
  fingerprints recognises a known error when looking for one document ([runbook](docs/operations.md#what-the-message-diagnostics-rest-on)).
  *Migrate*: nothing. A call sends as many requests as before. Both fields are missing where there is no error text: the
  message has no error, SAP has no text for it, or it isn't one of the 20 whose text is read. The output schema has the
  new fields, so a snapshot of `tools/list` differs.

## [4.6.0] - 2027-01-01

For whoever lets a program or an AI model read messages, partners and runtime data. Secrets are masked in results by
default, and now also where SAP sends the name and the value in two fields, for example the headers of a stored message.
A masked value can't be saved over the secret by mistake any more, and lists that are too long for a result say so.

No tool, parameter or field is removed or renamed, and `tools/list` is the same as before.

### Changed

- **A value is masked by its name wherever SAP sends the two in different fields**: SAP sends headers, parameters and
  many other things as a name and a value in two fields. Masking by the name of a field didn't find a password or an
  `Authorization` header there, except for the parameters of integration flows and the settings of connectors. Now one
  rule covers every such row in SAP's definitions, and a test compares it with them
  ([ADR 0008](docs/adr/0008-output-redaction.md#values-with-their-name-in-another-field)). New are:
  - string parameters of the Partner Directory in `sap_cpi_manage_partner_directory` and
    `sap_eic_manage_partner_directory`
  - custom header properties of a message in `sap_cpi_get_message_processing_logs` (`custom_headers`) and
    `sap_eic_get_message_processing_logs` (`custom_header_properties`), and there the attributes of adapters
    (`adapter_attributes`)
  - headers of stored messages and properties of their attachments in `sap_eic_manage_message_store`
  - runtime parameters in `sap_eic_manage_component`, parameters of a job in `sap_eic_manage_job`, properties of endpoints
    in `sap_apim_query_entities`, and what the steps of a formula sent and got in `sap_oc_manage_formula`
  - all of them in the other general queries and in the export tool (`sap_export_get`) in JSON, there also the headers of
    traced messages. A plan for an approval masks them as well.

  `sap_cpi_list_ended_messages` has always masked headers by their names. It goes by the same names now, and there a word
  such as `token` or `password` counts wherever it stands in the name. So `Ocp-Apim-Subscription-Key`,
  `Proxy-Authorization` and also `Token-Id` are masked there too. An empty value is shown there now. Next to a name, a
  number and a boolean are always shown, also in the settings of connectors and the parameters of integration flows,
  where SAP documents only texts.

  *Migrate*: a program that reads such a value gets `[REDACTED]`. The name stays, and so do an empty value, a number and a
  boolean. A name that ends with `alias`, `name`, `url`, `uri`, `endpoint`, `type`, `expiry`, `expiration`, `lifetime` or
  `validity` doesn't count as one of a secret. A value that comes without its name is masked as well, so read these rows
  without `$select=Value`. `MCP_REDACT_SECRETS=false` brings the values back in results, together with everything else
  that this setting masks. It doesn't change plans. The bodies of messages and binary parameters are shown as before.

  The digest of a plan still covers a secret that would be written, but not the present one any more: if somebody changes
  that one between the plan and the change, nobody notices, and the plan says so. If SAP has such a value in the object,
  a plan from before the update doesn't fit any more, and the change ends with `PLAN_STALE`. So make a new plan after the
  update, and use the same version where you plan and where you change.

### Fixed

- **A masked value isn't written back to SAP any more**: whoever read a value as `[REDACTED]` and sent it back, for example
  to copy a parameter from one partner to another, saved these characters in place of the secret, and SAP reported a
  success. Now such a change ends with `INVALID_REQUEST` before anything is sent, and so does the plan for it. The error
  names the argument ([ADR 0008](docs/adr/0008-output-redaction.md#no-mask-is-written-back)).
  *Migrate*: pass the real value, or leave it out if the change works without it. A text that only mentions the mark is
  sent as before. `MCP_REDACT_SECRETS=false` changes nothing here.
- **A list that was cut says so**: a result has at most `SAP_MAX_RESULTS` entries of a list, 50 by default. 19 lists left
  out the rest without a word, and in the structured form `page.truncated` was `false`. They are:
  - `list`, `list_pods`, `pod_events`, `pod_metrics` and `runtime_parameters` of `sap_eic_manage_component`
  - `adapter_attributes`, `custom_header_properties`, `attachments` and `message_store_entries` of
    `sap_eic_get_message_processing_logs`
  - `list_entry_properties`, `list_attachments` and `list_attachment_properties` of `sap_eic_manage_message_store`
  - `list_data_stores`, `list_entries` and `list_variables` of `sap_eic_manage_data_stores`
  - `list_queues` of `sap_eic_manage_messaging_queues` and `list_partners` of `sap_eic_manage_partner_directory`
  - `get_config` of `sap_oc_manage_instance` and `list_disabled_polling` of `sap_oc_manage_job`

  *Migrate*: the entries are the same as before. When some are missing, a note follows the JSON in the text, as in every
  other list, and `page` says it in the structured form. A program that reads the whole text of these lists as JSON has
  to expect it.

## [4.5.0] - 2026-12-31

For whoever watches integration flows and deploys them. A summary of failures says how many older messages SAP is still
trying again, and a deployment of a version that SAP doesn't have ends before anything is sent. Values that are named
like a secret are masked in more results. That closes two gaps in the tools for API Management and Open Connectors, which
are under *Security* below. A test tenant on Cloud Foundry has confirmed the changes for Cloud Integration.

No tool, parameter or field is removed or renamed. A snapshot of `tools/list` differs in the description and the output
schema of `sap_cpi_summarize_failures`.

### Added

- **Messages from before the window in a summary of failures**: `sap_cpi_summarize_failures` counts a message by its
  start. So one that SAP has been trying again for days was in no summary but that of its first day, and nothing said so.
  The new field `older_unfinished` of `summary` (in the text `olderUnfinished`) says how many messages that started before
  the window are in `RETRY` now, and which of them started first, with its integration flow. The health report has had
  such a field since 4.3.0 ([runbook](docs/operations.md#what-the-message-diagnostics-rest-on)).
  *Migrate*: every other number is the same as before. Each summary takes one more request to SAP, after the others. If
  SAP refuses it, or takes too long, `retry` is `null` and the summary comes all the same. A snapshot of `tools/list`
  differs in the description and the output schema of this tool.

### Changed

- **A deployment of a version that SAP doesn't have isn't sent any more**: SAP deploys the current version only. A test
  tenant answered another number with status 500 and "No message available.", which doesn't say why. Now
  `sap_cpi_manage_designtime_artifact` with `deploy` ends before that with `NOT_AVAILABLE` and names the current version,
  and so does the plan of such a deployment, also while SAP blocks the download of integration content
  ([ADR 0024](docs/adr/0024-checking-and-handing-over.md),
  [runbook](docs/operations.md#checks-before-a-deployment-and-what-to-register-after-it)).
  *Migrate*: the code is `NOT_AVAILABLE` instead of `UPSTREAM_ERROR`, and the error no longer says that the deployment may
  have started. If SAP doesn't show whether it has the version, the call goes to SAP as before.
- **Parameters of an integration flow that are named like a secret are masked in every result**: nobody should
  externalize a password, and some do. `sap_cpi_describe_integration_flow` has always shown `[REDACTED]` in place of the
  value of a parameter such as `db_password`. Now the results that have the parameters in SAP's own form do the same:
  those of `sap_cpi_manage_designtime_artifact` with `configurations` and of the export tool (`sap_export_get`) in JSON
  ([ADR 0008](docs/adr/0008-output-redaction.md)). `sap_cpi_get_entity` and `sap_cpi_query_entities` would do so too, if
  SAP sent parameters with `expand`. A test tenant refused that with status 501.
  *Migrate*: a program that reads such values there gets `[REDACTED]`. The name, the type and the description of the
  parameter stay, and so does an empty value. A name that ends with `alias`, `name`, `url`, `uri`, `endpoint`, `type`,
  `expiry`, `expiration`, `lifetime` or `validity` doesn't count as one of a secret, and a password inside another value
  is shown as before. A value that comes without its name is masked as well, so an export with `$select` has to ask for
  `ParameterKey` too. `MCP_REDACT_SECRETS=false` brings the values back, together with everything else that this setting
  masks. Archives, which the export tool returns with `format: binary`, are the same as before.
- **The description of an integration flow masks a few more parameters, and shows a few others**: names such as `Cookie`,
  `Consumer Key` and `App Key` count as those of a secret now, and one that ends with `expiry`, `expiration`, `lifetime`
  or `validity`, such as `Token Lifetime`, doesn't any more. The same goes for `readFlowContent` and `namesSecret` of
  `sap-integration-suite-mcp-server/flow-content`.
  *Migrate*: nothing, unless a program reads the value of such a parameter.

### Fixed

- **What is said about a version that SAP doesn't show**: two answers were wrong if a call named the number of a version.
  If SAP didn't have it, and then refused or failed to say which one it has, the plan of a deployment said that there is
  no such integration flow, and a person could approve that. Now there is no plan, and the error is that of SAP's answer
  ([ADR 0021](docs/adr/0021-changes-with-approval.md)). And if SAP had the version, but not its content, the error or the
  note said that SAP has another version, with the number of the same one. Now it says that the content isn't there.
  *Migrate*: `sap_cpi_read_artifact_content` answers `UPSTREAM_NOT_FOUND` in the second case, and not `NOT_AVAILABLE`.

### Security

- **Values of Key-Value Maps and secret settings of connectors are masked in every result.** Since 2.0.0, secrets in
  results are masked unless `MCP_REDACT_SECRETS=false` is set ([ADR 0008](docs/adr/0008-output-redaction.md)). Two kinds
  of values were shown all the same. The caller needed access to the server, and `sap.read` was enough:
  - the values of a Key-Value Map of API Management, in `sap_apim_query_entities` with `expand: keyMapEntryValues`.
    `sap_apim_manage_key_value_map` has always masked them.
  - settings of a connector such as `oauth.api.secret`, in `sap_oc_manage_instance` with `get_config`. SAP's definition
    has the name of a setting in `key` and its value in `propertyValue`, and the server looked at the names of the
    fields only.

  The export tool (`sap_export_get`), which is off by default, showed both as well. This rests on SAP's definitions: no
  tenant with these two services has been tried.
  *Migrate*: a program that reads such values there gets `[REDACTED]`. `MCP_REDACT_SECRETS=false` brings them back,
  together with everything else that this setting masks. If such a value has been in a result that it shouldn't have
  been in, for example in the context of an AI model, replace the secret.

## [4.4.0] - 2026-12-31

For whoever checks an integration flow before it is deployed, or registers what was deployed: one new tool for SAP's
own checks, and a deployment that says which version and which content it was about. Both ran against a test tenant on
Cloud Foundry ([what it has shown](docs/adr/0024-checking-and-handing-over.md#what-a-tenant-has-shown)).

No tool, parameter or field is removed or renamed. A snapshot of `tools/list` differs: there is one tool more,
`sap_cpi_manage_designtime_artifact` has a new optional argument and an output schema, and the one of `sap_plan_change`
has a new optional field.

### Added

- **SAP's checks of an artifact**: `sap_cpi_check_artifact` says whether SAP can build a saved integration flow
  (`validate`), starts a check of an integration flow or a script collection against SAP's design guidelines
  (`check_guidelines`), and shows what it has found, by severity (`guideline_results`). None of that changes the
  artifact, so a deployment that only reads has the tool as well, and it needs no approval
  ([ADR 0024](docs/adr/0024-checking-and-handing-over.md),
  [runbook](docs/operations.md#checks-before-a-deployment-and-what-to-register-after-it)).
  *Migrate*: `tools/list` has one tool more. For `validate`, SAP asks for the role `WorkspaceArtifactsDeploy`, and
  `--check` says so.
- **What a deployment has deployed**: the result of `sap_cpi_manage_designtime_artifact` with `deploy` names the version
  that `active` stood for, the hash of its content, the ID of the task and the latest check of the design guidelines.
  Audit records have the first three. The plan of a deployment and the question about one name the latest check, or say
  that there is none. If SAP's answer to a deployment leaves open whether it has started, the error says so, in the
  structured form as `advice`, a new field of errors. While SAP blocks the download of integration content (SAP Note
  3869706), there is no hash, and a note says why.
  *Migrate*: the tool has an output schema now, and the one of `sap_plan_change` has the new field `guidelines`, so a
  snapshot of `tools/list` differs. Every action of the tool returns SAP's answer in `structuredContent` too, under
  `untrusted`. A client that gives its model only this form then shows it in place of the text. The text of a deployment
  is SAP's answer as before, and a second block has the new facts. `deploy_status` has one if SAP's answer has no
  status, and with `SUCCESS`, because the flow can still be starting then. An answer that SAP calls JSON and that isn't,
  such as the bare ID of a task, was an error and is a success now. A deployment sends three requests more to SAP: two
  before it, and one after it. With an approval, a deployment and its plan together send 11 requests instead of 9.
  Without the role `WorkspacePackagesRead` a deployment works as before and says what it doesn't know.
- **A deployment of what the caller has read, and of nothing else**: with the new argument `expectedContentHash`,
  `sap_cpi_manage_designtime_artifact` deploys an integration flow only if its content is still the one with this hash.
  *Migrate*: the argument is optional. A client that uses it can get the new code `CONTENT_CHANGED`, or `NOT_AVAILABLE`,
  which it is for every flow while the block lasts.

### Changed

- **The plan of a deployment that names a version which SAP doesn't have**: SAP has the current version only. The plan
  said that nothing exists, and is refused now with the number that there is. If the archive that SAP sends names
  another version than the one that gets deployed, the plan has a note.
  *Migrate*: the code of this error is `NOT_AVAILABLE`. If there is no such integration flow at all, the plan is as
  before.
- If SAP sends an archive that can't be read, the plan of a deployment says so with the same code and another text.
  *Migrate*: nothing.
- **`--check` stays `ok` when only something optional fails**: if SAP answers with an error to the read for an
  `optional` permission, such as the state of External Logging, it is in `notChecked` now, with the reason. The tools
  work without it. If the role is missing, it is in `missingRoles` as before.
  *Migrate*: the exit code is 0 then, and was 1. Refused credentials and a wrong address still make it 1.

### Fixed

- **An error after an approval is used up isn't `retryable`**: if SAP can't be reached when an approved change starts, the
  error said that the same call can work later. It can't, because an approval counts once.
  *Migrate*: get a new plan and a new approval after such an error.

## [4.3.0] - 2026-12-31

The health report now shows messages from before its time window that aren't finished, for example one that SAP has been
trying again for days. The list of ended messages says which message called another one, and programs can read an
integration flow from a file without the server. A server whose port is taken now ends instead of serving nobody. The
container image is there for arm64 too.

No tool, parameter or field is removed or renamed. A snapshot of `tools/list` differs in two tools: the description and
the output schema of `sap_cpi_get_process_health`, and the output schema of `sap_cpi_list_ended_messages`.

### Added

- **Which message called this one**: `sap_cpi_list_ended_messages` passes on SAP's `PredecessorMessageGuid` as
  `untrusted.predecessor_message_guid` (in the text `predecessorMessageGuid`). With it, a program that keeps message
  headers can put the messages of integration flows that call each other in order, also if one flow calls two others. It
  takes no further request. SAP
  [doesn't have it](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/using-ids-to-filter-messages-a820752.md)
  after an aggregator, with AS2 and AS4, and if the calling adapter doesn't send the header
  `SAP_MessageProcessingLogId`; the field is left out then.
  *Migrate*: the output schema of the tool has one optional field more. SAP takes the ID from a header that a caller sets,
  so treat it as a claim.
- **Messages from before the window that aren't finished**: `sap_cpi_get_process_health` counts a message by its start, so
  one that SAP has been trying again for days was in no report but that of its first day, and the flow could have
  `no_messages`. The new field `older_unfinished` (in the text `olderUnfinished`) says how many messages that started
  before the window are in `RETRY` and in `PROCESSING` now, and which of them started first
  ([runbook](docs/operations.md#what-the-message-diagnostics-rest-on)).
  *Migrate*: the counts, the failure rate and the verdict are the same as before. Each report takes two more requests to
  SAP, after the others. If SAP refuses one of them, or takes too long, that part is `null` and the report comes all the
  same. For a window without messages, the note of this tool and of `sap_cpi_summarize_failures` now says that none
  *started* in it. A snapshot of `tools/list` differs in the description and the output schema of this tool.
- **Reading an integration flow from a file**: a program that has the ZIP archive of an integration flow can import
  `sap-integration-suite-mcp-server/flow-content`. `readFlowContent` returns what starts the flow, its channels, how its
  exception subprocesses end and the hash of its content. `readZip` returns the files of an archive, and `namesSecret`
  says whether a parameter may hold a secret. Types are included, and the version of the package covers all three
  ([README](README.md#reading-an-integration-flow-from-a-file),
  [ADR 0028](docs/adr/0028-reading-an-integration-flow-from-a-file.md)).
  *Migrate*: `package.json` has `exports` now, the list of what a program can import. The server under the name of the
  package and every file under its path are on it, so each `import` works as before; only a `require` of a file below
  `dist` now needs its ending, `.js`. The version doesn't cover the files below `dist`, and a later major version can
  take them off the list.
- **Container image for `linux/arm64`** in addition to `linux/amd64`. CI builds, starts and scans each platform on a runner
  of that architecture, and the weekly scan covers both.
  *Migrate*: nothing. The tags stay the same, and Docker picks the platform.

### Fixed

- **A port that another program has**: if something else already listened on `PORT`, the server logged
  `server.listening` all the same. Then it ended with exit code 0, or with a metrics port ran on without serving
  anybody, while clients talked to the other program. Now it ends with exit code 1, and the error names the port, the
  reason and the settings. An error about `MCP_METRICS_PORT` does so as well.
  *Migrate*: nothing, unless such a start has gone unnoticed so far.

## [4.2.0] - 2026-12-30

Corrections after the first run against an SAP tenant: the tools that read from Cloud Integration, on a test tenant on
Cloud Foundry. Nearly all of them worked as SAP documents it. Four calls failed there, and two tools gave a reason that
wasn't the right one. A second run with the corrections had no error.

No tool, parameter or field is removed or renamed. A snapshot of `tools/list` differs all the same: the descriptions of
five tools changed, and the output schemas of `sap_cpi_list_ended_messages` and `sap_cpi_get_inbound_access_log` have new
optional fields.

### Fixed

- **Custom headers of the messages that ended**: every call of `sap_cpi_list_ended_messages` with `headerNames` failed
  with `[UPSTREAM_ERROR]`, because SAP doesn't give custom header properties together with a list. The tool now reads them
  message by message ([runbook](docs/operations.md#listing-every-message)).
  *Migrate*: with `headerNames` a page has 100 messages at most, whatever `top` is, and takes one request to SAP for each
  message. Plan a first load with that ([how long it takes](docs/sap-api-policy.md#a-deployment-that-only-watches-messages)).
  Each message then has the new field `custom_headers_read` (in the text `customHeadersRead`): `false` if SAP couldn't
  give its custom headers.
- **Related messages with a custom header in `messageFilter`**: `sap_cpi_find_messages_by_business_key` sent the same
  kind of request when `includeRelated` and `messageFilter.customHeader` were used together, so it fails there too. It
  now looks at the custom headers of the first 50 related messages, with one request each, and says so if there are more.
  *Migrate*: nothing.
- **The runs of a message**: `sap_cpi_get_message_processing_logs` with `detail: "runs"` failed with
  `[UPSTREAM_ERROR]`. It asked for the steps of each run as well, for which SAP publishes no request.
  *Migrate*: `RunSteps` of a run has only SAP's link to the steps. For what went wrong in one, use `detail: "error_info"`.
- **The resource `sap://cpi/packages`** failed, because SAP can't be asked for some fields of a package alone. The server
  now picks them from the answer.
  *Migrate*: nothing. An entry has the same four fields as before, without SAP's `__metadata`.
- **The access log on Cloud Foundry**: `sap_cpi_get_inbound_access_log` listed the files and then refused to read them, and
  it didn't know the format of their lines. It reads both formats now. If `minStatus` leaves out lines that it can't
  read, `basis.notes` says how many, so that no result means that nothing was refused.
  *Migrate*: on Cloud Foundry the list has `entries`, the number of lines, in place of `size_bytes`, which was wrong
  there. `untrusted.forwarded_for` (in the text `forwardedFor`) has the second address of a line.
- **`--check`** reported the access log as missing on Cloud Foundry, because it asked in another way than the tool.
  *Migrate*: nothing.
- **Downloads that SAP blocks**: SAP blocks the download of integration content at present (SAP Note 3869706).
  `sap_cpi_describe_integration_flow` then said that the service key lacks a role, and `sap_cpi_read_artifact_content`
  and the plan of a deployment had only SAP's error. All three name the block now
  ([ADR 0022](docs/adr/0022-reading-the-content-of-artifacts.md#what-a-tenant-has-shown)).
  *Migrate*: the code of this error is `NOT_AVAILABLE` in place of `UPSTREAM_FORBIDDEN`. While the block lasts, no
  deployment can be approved (`MCP_APPROVAL=confirm` or `grant`): use SAP's web interface for it.
- **An earlier version of an artifact**: SAP has the current version only, and its error reads as if there were no such
  artifact. `sap_cpi_read_artifact_content` and `sap_cpi_describe_integration_flow` now say which version there is. So
  `compare` can't show what has changed since an earlier version: keep the result of `list` for that.
  *Migrate*: the code of this error is `NOT_AVAILABLE` in place of `UPSTREAM_NOT_FOUND`.
- **The state of External Logging behind a gateway**: SAP is asked by the first part of the host name in `SAP_CPI_URL`. If
  that isn't SAP's own host, the diagnostic tools said `not_available`, and now say `unknown`.
  *Migrate*: nothing. If you need the state, set `SAP_CPI_URL` to SAP's own address.

### Changed

- **The conformance test** accepts a query option only if SAP's definition offers it for that very request, or if an
  exception names SAP's documentation. Before, SAP's general list of options was enough, and three requests that failed
  on the tenant had passed. It also compares the values with SAP's list where there is one, as for fields and orders
  ([ADR 0015](docs/adr/0015-published-requests-only.md)).
- `scripts/verify-tenant.ts` asks what the first run left open.

## [4.1.0] - 2026-12-28

For reviewing what is inside an integration flow without opening SAP's editor: one new tool that reads scripts, mappings
and schemas, and compares two saved versions. It is off unless a setting turns it on, and it changes nothing in SAP. It
has not run against an SAP tenant.

### Added

- **The files of integration artifacts**: with `MCP_ALLOW_CONTENT_READS=true`, `sap_cpi_read_artifact_content` lists the
  files of a saved integration flow, script collection, message mapping or value mapping with their hashes, shows the
  text of a script, mapping or schema, and names the files that differ between two versions. Secrets that somebody
  wrote into a script are masked in the usual forms, not in all. If SAP sends another version than the one asked for,
  a note says so. The model of a flow and its parameters aren't shown
  ([ADR 0022](docs/adr/0022-reading-the-content-of-artifacts.md),
  [runbook](docs/operations.md#reading-the-content-of-artifacts)).
  *Migrate*: nothing. It is off by default, and `tools/list` is then as before. The first audit record of a process has
  the new setting `content_reads`.

## [4.0.0] - 2026-12-28

The server is a service that clients reach by address, and no longer a program that a client starts. That is breaking.
A deployment that is served over HTTP needs no change.

New are a tool for a program that keeps the headers of messages for longer than SAP does, off unless a setting turns it
on, and a filter for integration flows that several interfaces share. Neither has run against an SAP tenant.

### Removed

- **STDIO**: a client can't start this server as its child process any more. Streamable HTTP is the only transport
  ([ADR 0025](docs/adr/0025-streamable-http-only.md)).
  *Migrate*: start the server with `MCP_AUTH_ISSUER` and `MCP_AUTH_AUDIENCE`, and give each client its address
  ([README](README.md#connecting-mcp-clients)). The settings for SAP move from the client to the server. To try it on
  your own computer, `MCP_ALLOW_UNAUTHENTICATED=true` is enough. Claude Desktop reaches such an address only from the
  internet. A client that has to go on as it is names the last version with STDIO,
  `sap-integration-suite-mcp-server@3.5.1`, which gets no fixes any more.
  `MCP_ALLOW_UNAUTHENTICATED=true` had no effect over STDIO. Remove it from the settings of a client that starts the
  server itself: with it, the server now listens without sign-in on `127.0.0.1:3001`, or on `HOST`, and goes on running
  when the client ends.
- `dist/index.js` and the npm scripts `start:stdio`, `dev:stdio` and `run:stdio`. `npm start` and `npm run dev` start
  the HTTP server.
  *Migrate*: use `dist/streamable-http.js`, as the container image always has.
- The log events `server.started`, `server.connected` and `stdio.error`, which only STDIO had.
  *Migrate*: nothing over HTTP. There, `server.listening` says that the server is ready.

### Added

- **A list of all messages that ended**: `sap_cpi_list_ended_messages` lists the headers of the messages that ended in a
  time window, up to 1,000 with one request to SAP: status, times, IDs, sender, receiver, application message type,
  custom status and the custom header properties you name, and error texts with their fingerprints on request. The order
  is the same on every call, a page can't skip a message, and every page says which time span it covers, so the next run
  knows where to start. It reads no payload, no attachment and no trace. The tool is there only with
  `MCP_ENABLE_MESSAGE_LIST=true`, because it reads in bulk ([runbook](docs/operations.md#listing-every-message),
  [tool reference](docs/tools.md#sap_cpi_list_ended_messages), [ADR 0026](docs/adr/0026-listing-ended-messages.md)).
  *Migrate*: nothing, and `tools/list` is the same without the setting. With it, the technical user needs
  `MonitoringDataRead`. In [the schema of all results](schemas/tool-result/v1.json), `page.next` can now hold a `cursor`
  in place of `skip`; only this tool returns one. The settings in the audit records of a start and a stop have a new
  field, `message_list`.
- **The numbers of one interface**, for an integration flow that several share: `sap_cpi_get_process_health`,
  `sap_cpi_summarize_failures` and `sap_cpi_find_messages_by_business_key` take a `messageFilter` with any of `sender`,
  `receiver`, `applicationMessageType` and `customHeader` (a name and a value). Each is compared exactly with what SAP's
  log holds, and all that are given have to fit. Then everything a result counts or shows is about these messages alone;
  the deployment stays that of the whole flow. SAP does the filtering, so a call takes as many requests as for a flow of
  its own, and one more by a custom header; the search by a business key can take more
  ([tool reference](docs/tools.md#sap_cpi_get_process_health)). If a tenant refuses the filter or ignores it, the call
  fails, and doesn't return the numbers of the whole flow. A message that failed before the flow set the values isn't
  found, and a note in every such result says so ([runbook](docs/operations.md#one-interface-of-a-shared-flow),
  [ADR 0027](docs/adr/0027-messages-of-one-interface.md)). Whether a tenant filters as SAP documents it has not been
  tried, in particular by a custom header: SAP names that option in its documentation and not in its API definition.
  *Migrate*: nothing. Calls without the filter send the same requests and return the same results. The input and output
  schemas of the three tools have new optional fields (`messageFilter`, `basis.filtered_by`), so a snapshot of
  `tools/list` differs. A program that filters should check that `basis.filtered_by` is there: an older server drops the
  unknown input without a word.
- The [tool reference](docs/tools.md) lists the names inside an input that is an object.
  *Migrate*: nothing.
- [SAP's API Policy and this server](docs/sap-api-policy.md#a-program-that-keeps-message-headers) quotes what the policy
  says about systematic and large-scale extraction, names the rate for a first load of 30 days, and says what SAP
  documents about [External Logging](docs/sap-api-policy.md#saps-own-ways), its own way to send logs elsewhere.
  *Migrate*: nothing.
- The start and `--check` say when `MCP_ALLOWED_TOOLS` names a tool that another setting has to turn on.
  *Migrate*: nothing.

### Changed

- The command `sap-integration-suite-mcp-server` starts the HTTP server, as `sap-integration-suite-mcp-server-http`
  does. Without authentication it refuses to start, and its message says that STDIO is gone.
  *Migrate*: nothing for whoever uses the second name.
- `--check` always covers the settings for clients as well: the token issuer, its signing keys, and what reduces
  protection. Without these settings `ok` is `false`.
  *Migrate*: run the check with all settings of the server.
- `MCP_APPROVAL=confirm` always needs `MCP_STATE_KEY` or `MCP_STATE_KEY_FILE`.
  *Migrate*: nothing over HTTP, which needed it before.
- The entry in the MCP Registry describes a server at `http://127.0.0.1:{PORT}/mcp`, with the settings for signing in.
  *Migrate*: nothing.

### Fixed

- `sap_cpi_summarize_failures` could name an older failure as the last one of an integration flow (`last_message_guid`
  and its error) if SAP's log has no end for it and SAP lists it first. `last_failure_at` was right. Now they belong to
  the same message.
  *Migrate*: nothing.

## [3.5.1] - 2026-12-27

One fix for the security of a server that clients use over HTTP. No tool, parameter, action, field or setting changes.

### Security

- The limits on the body of a request over HTTP didn't apply to every request, so very many small values could still
  end a server with 512 MiB of memory. One request of 2 MB was enough without sessions (`MCP_STATELESS=true`), and six
  openings by one client with them. The caller needed access to the server, and `sap.read` was enough.
  - With a no-break space next to `application/json` in its `Content-Type`, a body was read by the MCP SDK and not by
    the server, without the limit of 10,000 values that came with 3.4.0. Unless `MCP_LEGACY_PROTOCOL=reject` was set,
    `MCP_MAX_BODY_BYTES` didn't apply either, only the SDK's own limit of 4 MiB. The server now reads every body that
    the SDK takes for JSON.
  - Values in `params.arguments` weren't counted for any method, although only `tools/call` has a tool that checks
    them. Now only the arguments of `tools/call` are left out.
  - A session kept the whole request that had opened it until it ended, since 2.0.0. Now it keeps only who has opened
    it.

  *Migrate*: nothing. A `prompts/get` with more than 10,000 values in its arguments gets the status 413. The prompts of
  this server take one or two texts.

## [3.5.0] - 2026-12-27

For telling whether an integration flow is failing at this moment, and what the status of its messages means. No tool,
parameter, action or field is removed or renamed, and no setting is new. Nothing here has run against an SAP tenant.

### Added

- **Whether an integration flow is failing now**: `sap_cpi_get_process_health` says how many messages with an error
  ended after the last one that completed (`errors_since_last_completed`), and which message in process started first
  and when (`oldest_processing`). The rules for the verdicts are the same as before
  ([runbook](docs/operations.md#what-the-message-diagnostics-rest-on)).
  *Migrate*: nothing is renamed or removed. The output schema has new fields and the description mentions them, so a
  snapshot of `tools/list` differs. For an integration flow with more than 200 messages in the window, a report can send
  up to 4 requests more: one if more than 20 messages are in process, and three in a long outage. These three can take
  three more to count, on a tenant whose lists don't say how many messages match. The
  [tool reference](docs/tools.md#sap_cpi_get_process_health) names every case.
- **How to read a status**: `sap_cpi_describe_integration_flow` says whether a message or a timer starts the flow
  (`started_by`), and how each exception subprocess ends (`exception_subprocesses`). With a normal end, SAP can show a
  message as `COMPLETED` although there was an error, and `basis.notes` says so then
  ([runbook](docs/operations.md#what-a-status-says-about-a-delivery)). It has not run against a tenant.
  *Migrate*: as above, a snapshot of `tools/list` differs. One call sends as many requests as before. When the content
  of the flow can't be read, the notes name the new fields as well.
- **A name for the rules of error fingerprints**: `fingerprint_format` (in the text `fingerprintFormat`), now
  `error-fingerprint/v1`, stands next to every fingerprint of `sap_cpi_summarize_failures` and
  `sap_cpi_get_process_health`. The values are those of every release since 3.1.0, and only a major version can bring
  other rules, under another name.
  *Migrate*: the output schemas have the new field, so a snapshot of `tools/list` differs. A program that keeps
  fingerprints can keep the name with them.
- [Example results](schemas/tool-result/examples/README.md) of four tools, for writing and testing a program that calls
  them. All values are invented, and they come from a simulated SAP, not from a tenant.
  *Migrate*: nothing.

### Fixed

- A structured result of a tool with an output schema could be longer than `MCP_MAX_RESULT_BYTES` when it had many long
  texts, because a few words of each were always kept. Now `…` is left of some if that makes the result fit.
  *Migrate*: nothing.
- If SAP's log has no end for some messages, `sap_cpi_get_process_health` could name an older one as the latest failure
  or the last success. With more than 100 such errors in one status, `newest_error` could be too old as well, and
  `completed_since` too high. SAP doesn't say how it sorts such messages. Now the one that started last is found, unless
  a status has more than 100 messages (completed ones: more than 20) of which only some have an end
  ([runbook](docs/operations.md#what-the-message-diagnostics-rest-on)). Whether a tenant has such messages hasn't been
  checked.
  *Migrate*: nothing. For each status with many of them, a report sends one or two requests more.
- `sap_cpi_get_process_health` named an old last success (`last_completed_at`) when SAP's log had kept failures only for
  some time since then. Now the field is left out, as it already was if the newest error comes from such a time.
  *Migrate*: nothing.

## [3.4.0] - 2026-12-27

For changes that a person has seen and approved, for signing in at SAP with a certificate or a secret from a file, and
for seeing whether a failure is over. No tool, parameter or action is removed or renamed, and approvals are off by
default. Nothing here has run against an SAP tenant.

### Added

- **Client certificates in place of client secrets**: `SAP_<SERVICE>_CLIENT_CERT_FILE` and
  `SAP_<SERVICE>_CLIENT_KEY_FILE`, for every service with a client ID. The request for the access token then uses
  mutual TLS; calls to SAP carry the token as before
  ([ADR 0020](docs/adr/0020-certificates-and-secret-files.md), [runbook](docs/operations.md#credentials-from-files)).
  The log, a new metric (`sap_client_certificate_expiry_timestamp_seconds`) and `--check` say when a certificate
  ends. It has not run against a tenant.
  *Migrate*: nothing. A service key with a certificate has another token address, which goes into
  `SAP_<SERVICE>_TOKEN_URL`.
- **Secrets from files**: a `_FILE` variant for `SAP_<SERVICE>_CLIENT_ID`, `SAP_<SERVICE>_CLIENT_SECRET`,
  `SAP_OC_USER_SECRET` and `SAP_OC_ORG_SECRET`. The server reads the files again while it runs, so a new secret needs
  no restart.
  *Migrate*: nothing. A variable and its file can't both be set, and a service with a file needs all parts of its
  credentials. The report of `--check` has the new field `certificates` when a service signs in with one.
- **`sap_plan_change`** shows what a change would do before anybody makes it. It takes the tool and the arguments of
  a call that writes or destroys, and only reads: the request that would go to SAP, the object as it is there now, what
  the change would touch (inbound endpoints, messages in the last 24 hours), and a digest that stands for exactly this
  change in this state. A read-only deployment offers it too ([ADR 0021](docs/adr/0021-changes-with-approval.md)). It has
  not run against a tenant.
  *Migrate*: `tools/list` has one tool more, so a client that compares it with a snapshot needs a new one. A plan needs
  the roles for reading what the change touches; `--check` and the
  [role tables](docs/operations.md#roles-at-sap) name them.
- **Changes with a person's approval**: `MCP_APPROVAL=confirm` makes the client ask its user before every change, and
  `MCP_APPROVAL=grant` lets a change through only with an approval that an issuer you trust has signed for this change,
  this state and this client. It works once. If SAP has changed since the plan, nothing is changed
  ([runbook](docs/operations.md#changes-with-approval)). New settings: `MCP_STATE_KEY`, `MCP_STATE_KEY_FILE`,
  `MCP_APPROVAL_ISSUER` and `MCP_APPROVAL_JWKS_URI`. `grant` runs one replica. Integration flows whose content SAP
  doesn't hand out (packages that can only be configured) can't be deployed with an approval. Neither can a call with
  more than 20,000 values in its arguments be approved; a large message can go as one text.
  *Migrate*: nothing, the default is `off`. With another value, clients that branch on error codes add
  `APPROVAL_REQUIRED`, `APPROVAL_INVALID`, `APPROVAL_DECLINED` and `PLAN_STALE`, and a client that can't show questions
  gets the protocol error -32021. Audit records have the new field `approval`, the new type `approval_requested`, and
  `approval` and `approval_issuer` in the settings; the metric `mcp_tool_calls_total` has the new outcome `asked`.
- **`deploy_status`** in `sap_cpi_manage_designtime_artifact` says how a deployment went, from the task ID that
  `deploy` returns.
  *Migrate*: the tool has one action and one parameter (`taskId`) more. SAP names no role for this request. It has not
  run against a tenant.
- **Whether a problem is over**: `sap_cpi_get_process_health` names the newest message with an error, whichever of
  `FAILED`, `ESCALATED` and `RETRY` it has, with the time it ended and how many messages completed after that
  (`newest_error`), and says when a message last completed (`last_completed_at`). `last_failure` is still the latest
  message in the most serious status, so it can be an older one. Cancelled, discarded and abandoned messages are now
  counted by themselves too, and still in `other`
  ([runbook](docs/operations.md#what-the-message-diagnostics-rest-on)).
  *Migrate*: nothing is renamed or removed. The output schema has new fields and the description mentions them, so a
  snapshot of `tools/list` differs. A program that adds up the fields of `messages` leaves out `cancelled`, `discarded`
  and `abandoned`: they are part of `other`.
- `sap_cpi_describe_integration_flow` says how many of the latest 100 messages have an application message ID
  (`latest_messages`), and so whether the flow can be searched by a document number.
  *Migrate*: the output schema has one field more and the description mentions it, so a snapshot of `tools/list` differs.
  `basis.log_levels` covers these 100 messages, not only the latest five. One call sends as many requests as before.
- The [tool reference](docs/tools.md) says how many requests one call of `sap_cpi_get_process_health`,
  `sap_cpi_summarize_failures` and `sap_cpi_find_messages_by_business_key` sends to SAP, and
  [sap-api-policy.md](docs/sap-api-policy.md#a-deployment-that-only-watches-messages) has a request rate for a
  deployment that offers these three only. The numbers come from a simulated message log: these three tools and
  `sap_cpi_describe_integration_flow` have never run against an SAP tenant.
  *Migrate*: nothing.

### Changed

- **Fewer requests to SAP.** For an integration flow with up to 200 messages in the window, a health report sends 2 to
  4 requests (before: 7 to 12) and a failure summary 1 to 4 (before: 4 to 7). For one with more messages, a health
  report sends 8 to 10 if some have an error (before: 9 to 12), otherwise 7 or 8 as before. It sends 3 more than that if
  messages were cancelled, discarded or abandoned, or if new ones may have arrived during the call. A summary reads up to
  1,000 messages of a status with one request; it used to take one for every 100.
  *Migrate*: one answer of SAP can be larger now, about 200 KB for a health report and 1 MB for a summary with
  `maxMessages: 1000`. If you have set `SAP_MAX_RESPONSE_BYTES` lower than that, raise it.

### Fixed

- A field with the name `__proto__` inside an answer of SAP was left out of the result without a word.
  *Migrate*: nothing.
- When SAP stopped accepting an access token before it expired, a write that needed a CSRF token first failed, such as
  the first one after the start, and so did the next ones until a call that reads got a new token. The request for the
  CSRF token now gets one as well.
  *Migrate*: nothing.
- **Updates changed more than the caller named.** They now send what is named and nothing else. None of this has run
  against a tenant:
  - `sap_oc_manage_formula` replaced the whole formula, so another name or description would have removed its steps and
    triggers. It now uses SAP's `PATCH` for them. With new steps or triggers it reads the formula first and sends it
    back complete.
  - `sap_apim_manage_provider` set the port to 443 and the authentication to `Basic` with every update, and never sent
    `useSSL`. Its input schema has no defaults for them any more, because a client that fills in a form would send them
    with an update. A new provider gets the same values as before.
  - `sap_em_manage_queue` set the access type of the queue to `EXCLUSIVE`.
  - `sap_eic_manage_job` sent an empty list when no parameters were named. SAP resets parameters that aren't sent to
    their defaults either way; the description of the action now says so and points to `patch`.

  *Migrate*: look at the formulas, API providers, queues and jobs that an earlier version has updated. Whoever relied
  on one of these defaults in an update names the value. Updating the steps of a formula takes one more request, which
  reads it. The descriptions of these parameters say more and three defaults are gone, so a snapshot of `tools/list`
  differs.
- A zero in `quotaCount` of a new API product or in `port` of an API provider was replaced by the default.
  *Migrate*: nothing.
- A health report could lack `other`, or show a wrong number there, when a message arrived during the call.
  *Migrate*: nothing.
- After SAP had answered with 429, all requests that waited for the end of the pause started together, and those that
  were already waiting for their turn didn't wait for its end. Both now keep to the pause and then to
  `SAP_RATE_LIMIT_PER_MINUTE` and `SAP_RATE_LIMIT_BURST`.
  *Migrate*: a request whose turn comes after its deadline because of the pause is refused with
  `UPSTREAM_RATE_LIMITED`. It used to be sent.
- When the system clock was set back, as on a machine that starts with a wrong time, limits lasted until the clock
  had caught up. Requests to SAP were refused with `RATE_LIMITED`, after several errors of SAP with
  `UPSTREAM_UNAVAILABLE`. A client got the status 429 after `MCP_RATE_LIMIT_PER_MINUTE` requests, however slowly it
  sent them, and idle sessions stayed open.
  *Migrate*: nothing.
- `sap_cpi_find_messages_by_business_key` relied on the number that SAP gives with a list. SAP describes it in two
  ways. If it covers the list alone, a search by an ID that found more than `top` messages said `complete: true`. The
  server now asks for a count when the list can't tell. That takes one more request when exactly `top` messages match.
  *Migrate*: nothing.
- `sap_ia_manage_content` dropped every character of `contentZipBase64` that isn't base64 and sent the rest.
  `sap_eic_manage_partner_directory` sent any text as the value of a binary parameter, for which SAP takes base64 only.
  *Migrate*: a text that isn't base64 is refused with `INVALID_REQUEST`. Line breaks are allowed.
- An error page with very many tags, from SAP or from a gateway in front of it, kept the server busy for seconds.
  *Migrate*: nothing.
- A log line got as long as a caller made it, for example with a long ID or a list of them. Container runtimes split
  a line of more than 16 KB, so a program couldn't read it any more. Such a line is now shortened, after the
  credentials in it are masked. It keeps all its fields, and all names in `targets`. In every line,
  `U+FFFD` takes the place of a NUL or half of a surrogate pair, which strict JSON readers refuse.
  *Migrate*: nothing. A shortened line has the new field `shortened`. The `targets` of a refused call no longer show
  arguments that the tool doesn't have.
- A request over HTTP whose body can't be read (too large, no JSON, an unknown encoding) gets a JSON-RPC error and
  one line in the log, `http.rejected`. It used to get a web page, which outside of the container image showed the
  stack with the paths of files, and the log got many lines that weren't JSON.
  *Migrate*: the status codes are the same (400, 413 and 415). `mcp_http_rejections_total` has the new reason `body`.
- The Kubernetes example limits a request to 2 MiB, which fits its memory limit of 512 MiB: a request with very many
  small values needs 50 to 80 times its size while the server reads it
  ([capacity model](docs/performance.md#capacity-model-per-instance)).
  *Migrate*: with less than 1 GiB of memory set `MCP_MAX_BODY_BYTES` lower than its default of 10 MiB.
- A STDIO server ends whenever its client is gone or the connection is closed. With `MCP_METRICS_PORT` it stayed for
  good if the client closed `stdout` before `stdin`, left during the start, or sent a message of more than 10 MiB. If
  the client crashed, the last audit records were missing.
  *Migrate*: nothing.
- A server that can't write its log any more, because the reader of `stderr` is gone or the disk is full, still
  completes its audit records before it ends, and an HTTP server its calls as well. It used to stop in the middle of
  them. The exit code is 1 as before.
  *Migrate*: nothing.
- An error that nobody caught is one line in the log like everything else, as `server.fatal` with the stack. Node used
  to print it over several lines, with whatever the error held.
  *Migrate*: a rule that looks for such an error in the log now looks for `server.fatal`. The exit code is 1 as before.
- A warning of Node itself is one line in the log as well, as `node.warning`. It used to be plain text, for example when
  a client over STDIO doesn't read its answers.
  *Migrate*: `NODE_NO_WARNINGS=1` still switches warnings off. Node's options `--disable-warning`,
  `--redirect-warnings`, `--trace-deprecation` and `--trace-warnings` have no effect on them any more, nor has
  `NODE_REDIRECT_WARNINGS`.

### Security

- A request of 1 MB could end a server with 512 MiB of memory: a list with very many wrong entries, such as numbers
  where a tool takes texts, needed several hundred times its size. The caller needed access to the server, and
  `sap.read` was enough. An argument that its tool declares as a list now has at most 10,000 entries, and so has
  `query` of `sap_export_get`. That is checked before the entries are. An error about arguments names the first 20
  problems and counts the others.
  *Migrate*: a longer list goes in several calls. The input schemas name the limit (`maxItems`, `maxProperties`), so a
  snapshot of `tools/list` differs.
- A message of 2 MB with very many small values in the capabilities of the client could end a server with 512 MiB of
  memory, or keep it busy for a long time. The caller needed access to the server, and `sap.read` was enough. Besides
  the arguments of its calls, a request over HTTP now has at most 10,000 values. One with more gets the status 413
  ([what counts](docs/operations.md#7-capacity-and-scaling)).
  *Migrate*: nothing. No client that we know comes near that.
- One request with an address that can't be parsed, such as `//`, to the operations listener (`MCP_METRICS_PORT`)
  ended the server, since 2.0.0. The listener asks for no authentication, but it is off by default and bound to
  127.0.0.1. Such an address now gets a 404.
  *Migrate*: nothing. With an earlier version, let only your monitoring reach that port.
- A call could stay out of the log. The log masks credentials, and that failed on a text of more than about five
  million characters that begins like one. Its line was missing then: `audit` of a refused call with such a request
  ID, and of a change with such an entry in a list. The change was made, and its caller got an error. The caller
  needed access to the server. The separate audit records (`MCP_AUDIT_OUTPUT`) only lacked refused calls of tools
  that the server doesn't offer. The log now takes a text of any length.
  *Migrate*: nothing.
- `sap_cpi_describe_integration_flow` (new in 3.3.0) masks credentials in the values of parameters and channels, but
  it could show a password, or a part of one. That happened where it cut a value of more than 500 characters, such as
  a list of addresses like `https://user:password@host`, and with a secret in quotes that holds a quote itself. The
  caller needed `sap.read`. Values are now masked before they are cut.
  *Migrate*: if a flow that 3.3.0 has described holds a password in such a value, replace the password.
- A secret with a line break or another character that HTTP doesn't allow in a header was repeated in the error text
  of the failed request, and so reached the client and the log. This concerned `SAP_OC_USER_SECRET` and
  `SAP_OC_ORG_SECRET`, whose requests never worked with such a value. The error now names the header only.
  *Migrate*: whoever finds such an error in a log replaces the secret.
- A user name and a password in `SAP_<SERVICE>_TOKEN_URL` were repeated in the same way. Requests with such an address
  never worked either. The error now says only that they are there.
  *Migrate*: whoever finds such an error in a log replaces the password.

## [3.3.0] - 2026-12-26

For finding out why a document didn't arrive: the JMS queues of Cloud Integration, what changed before a failure,
what an integration flow is made of, and where else a document went. No tool, parameter or action is removed or
renamed. Nothing here has run against an SAP tenant.

### Added

- **`sap_cpi_manage_messaging_queues`**: the JMS queues of Cloud Integration, with the actions and access levels
  that `sap_eic_manage_messaging_queues` has for an edge runtime. It shows how full the broker is, which queue
  has a backlog, and for each message whether it failed, how often SAP retried it and which processing log
  belongs to it. A result says when SAP has more messages than it shows; SAP itself cuts a list without saying
  so. `move_messages` and `retry_messages` take message IDs, filters, or `allMessages: true`, and are refused
  without one of them, because SAP would take such a call for the whole queue
  ([ADR 0018](docs/adr/0018-moving-and-retrying-jms-messages.md)). The tool has not run against a tenant.
  *Migrate*: `tools/list` has one tool more, so a client that compares it with a snapshot needs a new one. Its
  actions follow the read-only profile, the scopes, `MCP_ALLOWED_TOOLS` and `MCP_ALLOW_PAYLOAD_ACCESS`.
  Reading needs no role beyond `DataStoresAndQueuesRead`; retrying needs `QueuesRetry`, and message contents
  `MessagePayloadsRead`. SAP's MCP Gateway takes up to 50 tools per server, and with all six services configured
  this server now offers more: configure fewer services there, or name the tools in `MCP_ALLOWED_TOOLS`
  ([gateways.md](docs/gateways.md)).
- **`sap_cpi_list_recent_changes`** answers what changed before something stopped working: deployed artifacts,
  keystore entries, user credentials and OAuth2 client credentials, newest first. It names objects and times,
  never the user or secret in a credential, and who made a change only with `includeActor: true`. Every result
  says what the list can't show: SAP keeps the latest change of an object only, and no deletions. The tool has
  not run against a tenant.
  *Migrate*: `tools/list` has one tool more. It needs no role beyond `MonitoringDataRead`. A source that SAP
  refuses or doesn't offer is named in the result, and the others are shown.
- **`sap_cpi_describe_integration_flow`** shows what one integration flow is made of: package, saved and deployed
  version, inbound endpoints, sender and receiver channels with adapter, address, authentication method,
  credential alias and queue, externalized parameters, the names of the custom header properties in recent
  messages, and messages per day for the last seven days. The channels come from the archive that SAP exports,
  which the server reads as untrusted input with limits on size and depth, and without a new dependency. Values
  that are or look like secrets are masked ([ADR 0019](docs/adr/0019-describing-an-integration-flow.md)). The tool
  has not run against a tenant.
  *Migrate*: `tools/list` has one tool more. It needs `WorkspacePackagesRead` and `MonitoringDataRead`. A part that
  SAP refuses is named in the result, and the others are shown. One call sends about 20 requests to SAP.
- **`content-hash/v1`** identifies the content of an integration flow, so that two versions, or two tenants, can be
  compared: `content_hash` in the result of the tool above. [content-hash.md](docs/content-hash.md) describes it
  for programs that compute it themselves, with test vectors in
  [schemas/content-hash](schemas/content-hash/v1-vectors.json). Not confirmed on a tenant: that SAP exports one
  version twice with the same hash.
- **`includeRelated`** on `sap_cpi_find_messages_by_business_key` follows a document across integration flows: each
  message found comes with the other messages of its correlation ID in time order, and those that failed with
  their error text. A document often fails in a later flow than the one that logged its number. One call reads up
  to 10 correlation IDs, 50 messages of each and 20 error texts, and says what it left out. It has not run
  against a tenant.
  *Migrate*: nothing. The option is off by default, and its fields (`related`, and `error` in `untrusted`) are
  declared in the output schema of the tool, so a client that compares `tools/list` with a snapshot needs a new one.

### Changed

- The prompt `cpi-troubleshoot-failed-messages` looks for recent changes before it goes into single messages, and
  for one message it follows the document into the other flows.
  *Migrate*: nothing. A deployment whose `MCP_ALLOWED_TOOLS` leaves out one of these tools skips that step.

## [3.2.1] - 2026-12-25

One correction to a tool of Edge Integration Cell. It has not run against an SAP tenant.

### Fixed

- **`sap_eic_manage_messaging_queues` moves and retries only the messages that a call names.**
  `move_messages` and `retry_messages` accepted `correlationId`, `mplId`, `sender` and `receiver` and never sent
  them to SAP, which then takes the call for the whole queue. So a call meant for one document could move or
  retry every message in the queue. The filters are now sent, and the audit records name `mplId` and
  `correlationId`.
  *Migrate*: `tools/list` stays the same. If you moved or retried messages by one of these four filters, check
  the queues that were named. Two kinds of calls are now refused with `INVALID_REQUEST` before anything is
  sent: message IDs together with filters, because SAP takes only one of the two, and IDs or filters that are
  all empty, because that would be the whole queue again. A call without any of them still applies to the whole
  queue.

## [3.2.0] - 2026-12-25

For programs that call the server, and for those who watch over them. Results and errors have a structured
form next to the text, every agent call can leave a record for a SIEM, and a deployment can have a name and a
short list of tools. All of it is off until it is set, except the structured form of errors and of the five
diagnostic tools. Nothing here has run against an SAP tenant.

### Added

- **Names for a deployment**: `MCP_CUSTOMER`, `MCP_TENANT` (default: the host in `SAP_CPI_URL`) and
  `MCP_LANDSCAPE` (`dev`, `test` or `prod`). The new metric `mcp_server_info` carries them, with the
  server's version, so that one dashboard can tell several deployments apart
  ([operations runbook](docs/operations.md#4-metrics)). Structured results name them as `source`.
  *Migrate*: nothing. All three are optional.
- **`MCP_ALLOWED_TOOLS`** narrows a deployment to the tools it is for, as `<tool>` or `<tool>:<action>`,
  separated by commas. Whatever it leaves out is not offered, and a call to it is refused and audited as
  `FORBIDDEN_BY_PROFILE`. Resources follow: each is offered only with a tool that returns the same rows. An
  unknown name stops the start, and `--check` names it and asks only for the roles that the listed tools need
  ([operations runbook](docs/operations.md#offering-only-some-tools),
  [ADR 0013](docs/adr/0013-tool-visibility-and-payload-access.md)).
  *Migrate*: nothing until you set it. A client that compares `tools/list` or `resources/list` with a
  snapshot then needs a new one.
- **Structured results**. The five diagnostic tools publish an `outputSchema` and return their result as
  `structuredContent` next to the text, which stays as it is. Text that other people wrote (names, error
  texts, header values, log lines) stands there only in objects named `untrusted`; `source` names the
  deployment that answered, and `page` says whether something is missing
  ([operations runbook](docs/operations.md#results-for-programs), [ADR 0016](docs/adr/0016-structured-results.md),
  [JSON Schema](schemas/tool-result/v1.json)).
  *Migrate*: `tools/list` changes: `sap_cpi_find_messages_by_business_key`, `sap_cpi_summarize_failures`,
  `sap_cpi_get_process_health`, `sap_cpi_check_expiring_security_material` and
  `sap_cpi_get_inbound_access_log` have an `outputSchema`, so a client that compares it with a snapshot needs
  a new one. Some clients give the model the structured form instead of the text, among them Visual Studio
  Code and Claude Code; there the results of these five tools now appear under the new field names.
  `MCP_STRUCTURED_RESULTS=off` keeps everything as it was.
- **Every error says whether to try again**: `structuredContent` holds `error_code`, `retryable` and, if
  known, `retry_after_seconds`. A change that SAP may have carried out is never `retryable`.
  *Migrate*: nothing. The text still starts with the `[CODE]`. Clients that give the model the structured form
  show it these fields instead.
- **`MCP_STRUCTURED_RESULTS=all`** gives every other tool a structured form too, with one shape: what SAP
  returned stands in `items[].untrusted` or `item.untrusted`. It is not the default, because a client that
  passes both forms to its model would pay for long lists twice.
- **Audit records for a SIEM**: `MCP_AUDIT_OUTPUT=stderr`, or the path of a file, turns on one JSON record per
  tool call and resource read, and two per change. A record says who called and for which person, which
  deployment answered, what was done to which object in SAP and how it ended. Arguments that name no object
  appear only in a hash, and payloads, results and error texts not at all. A change is on record before SAP is
  called; if that isn't possible, it is refused. Start, stop and a heartbeat are recorded too, and a gap in the
  numbers of the records shows that one is missing
  ([operations runbook](docs/operations.md#audit-records-of-agent-calls),
  [ADR 0017](docs/adr/0017-agent-audit-records.md), [JSON Schema](schemas/agent-audit/v1.json)). An example for
  the OpenTelemetry Collector sends them on ([deploy/opentelemetry-collector](deploy/opentelemetry-collector/README.md)).
  *Migrate*: nothing. It is off by default, and the events `audit`, `tool.call` and `sap.request` stay as they are.
- **Error code `AUDIT_UNAVAILABLE`**: the server couldn't record a change, so it didn't make it.
  *Migrate*: clients that branch on error codes add this one. It appears only with `MCP_AUDIT_OUTPUT`.

### Changed

- **A result above `MCP_MAX_RESULT_BYTES` is cut between two entries**, or inside a long text, so that its JSON
  can always be parsed. It used to end anywhere. The limit applies to the text and to the structured form,
  each by itself.
  *Migrate*: nothing, unless a program repairs the cut JSON; it can stop doing that. For a list, the note behind
  the text now says how many entries are shown.
- Development: TypeScript 7.1, the native compiler, type-checks and builds (`@typescript/native`),
  and typescript-eslint keeps the TypeScript 6 API through the `typescript` alias, as Microsoft
  recommends until typescript-eslint supports TypeScript 7. The emitted JavaScript is byte-identical
  to TypeScript 5.9's ([ADR 0014](docs/adr/0014-typescript-7.md)).

### Fixed

- **An odd value in SAP's answer no longer fails a diagnostic tool.** A date outside the years 0 to 9999, or a
  message GUID or log level that is no text, used to end the whole call with an error. It is left out now.

### Security

- **A call that is classed as reading can send nothing but `GET`.** No tool sent anything else before. The check
  makes sure that a wrong classification can't change something in SAP without a scope, a profile or a record.
  *Migrate*: nothing.

## [3.1.0] - 2026-12-24

Right requests, honest answers. Everything the server sends to SAP is something SAP publishes, and a
call that SAP doesn't offer says so; most of the calls replaced below failed at SAP before. The message
diagnostics say what they rest on and claim nothing that SAP's log can't carry. `tools/list` changes;
read the *Migrate* notes. Nothing here has run against an SAP tenant.

### Added

- **A conformance test** compares every request the tools and resources can send with SAP's API
  definitions in `specs/`: service, path, key names, method and required options
  ([ADR 0015](docs/adr/0015-published-requests-only.md)). It is part of `npm run verify`.
- **Error code `NOT_AVAILABLE`**: SAP offers no such request, in general, at the configured address or
  in the environment the tenant runs in (Cloud Foundry or Neo). The message names the alternative if
  there is one. The server gives the same answer for every request outside the services SAP publishes
  for a domain, also in `sap_export_get`.
  *Migrate*: clients that branch on error codes add this one. A pipeline that exports from a path
  outside SAP's published services now gets this error.
- **Optional parameters for keys that SAP asks for**: `type` in `sap_cpi_manage_data_store`;
  `parameterType`, `agency` and `scheme` in `sap_cpi_manage_partner_directory`; `timeZone` in
  `sap_apim_get_analytics`.
- **The partner directory of an edge runtime through SAP's cloud access**:
  `SAP_EIC_URL=https://<API host>/location/<runtime location>`.
- **`basis` in the message diagnostics**: the log levels found, whether External Logging is active, and
  what follows from that for the result ([operations runbook](docs/operations.md#what-the-message-diagnostics-rest-on)).
  *Migrate*: the state of External Logging needs the role `ExternalLoggingActivationRead`. Without it the
  tools work and report `unknown`.
- **`from` and `to`** (ISO 8601 with a zone) in `sap_cpi_find_messages_by_business_key`,
  `sap_cpi_summarize_failures`, `sap_cpi_get_process_health` and the list of
  `sap_cpi_get_message_processing_logs`. `from` takes the place of `sinceHours`.
- **`--check`** on both commands and in the image: gets a token for each configured service, sends one
  small published `GET` per permission the offered tools need, and prints a JSON report of what works,
  which roles are missing, what the tenant doesn't have and which settings are unsafe. The exit code is 1
  when something can't work ([operations runbook](docs/operations.md#checking-a-deployment)).
  *Migrate*: nothing. A container or a pipeline can run it before the server starts.
- **[Roles at SAP](docs/operations.md#roles-at-sap)**: each tool with the role its service key needs, and
  the roles that a read-only deployment can do without.
- **Tested with the official Python SDK**: CI calls the built server with `mcp` 2.3.0, over HTTP with a
  bearer token and over STDIO, at MCP 2026-07-28 and 2025-11-25. Until now only the TypeScript SDK was
  tested.
- **`scripts/verify-tenant.ts`** in the repository calls every read action against a real tenant and
  writes a report without a single value of the tenant
  ([contribution guide](CONTRIBUTING.md#checking-against-a-real-tenant)).
- **More in the existing results**:
  - `sap_cpi_summarize_failures`: `escalated`, `retry` and `integrationFlowsAffected`; per flow `escalated`,
    `retry` and `errors`, the distinct errors of its three latest messages with a stable `fingerprint`.
  - `sap_cpi_get_process_health`: `status` and `fingerprint` in `lastFailure`.
  - `sap_cpi_get_message_processing_logs`: `errorText` with detail `error_info`, and the statuses `RETRY`,
    `CANCELLED`, `DISCARDED` and `ABANDONED`.
  - `sap_cpi_find_messages_by_business_key`: `hitsRead` for a custom header search, which reads up to 500
    hits instead of 50.
  - `sap_cpi_check_expiring_security_material` and `sap_cpi_get_inbound_access_log`: `complete`.
- **[SAP's API Policy and this server](docs/sap-api-policy.md)**: SAP's rules, what the server does
  about each one, SAP's rate limits, when a use of the export tool counts as large-scale extraction,
  and what an operator has to settle. The [gateway guide](docs/gateways.md) now has the facts SAP
  documents about its MCP Gateway, among them the limit of 50 tools per MCP server.

### Changed

- **Requests that SAP doesn't publish are replaced by the published ones.** No tool, parameter or
  action was removed or renamed, and no parameter became required in a schema. Where SAP needs a key
  that a call leaves out, the call answers `[INVALID_REQUEST]` and names it.

  | Tool | Change | *Migrate* |
  |---|---|---|
  | `sap_cpi_manage_designtime_artifact`, `list` | needs `packageId`: SAP lists artifacts per package | pass `packageId` |
  | `sap_cpi_manage_data_store`, `get_entry` and `delete_entry` | need `integrationFlow` (an empty string for global visibility), and `type` for stores that adapters and some flow steps create | take the keys from `list_entries` |
  | `sap_cpi_manage_data_store`, lists | the server filters them, because SAP can't | nothing; a note says when SAP has more entries than were read (5,000) |
  | `sap_cpi_query_entities` on `DataStores`, `DataStoreEntries` and `Variables` | the server applies `top` and `skip`; `filter`, `select`, `orderBy`, `expand` and `inlinecount` are refused, because SAP supports none of them | leave them out, or narrow the list with `sap_cpi_manage_data_store` |
  | `sap_cpi_get_entity` | refuses a plain ID where SAP combines several keys, and unknown key names | pass the predicate, for example `Id='Flow1',Version='active'` |
  | `sap_cpi_manage_security_material` and `sap_cpi_get_entity`, keystore entries | take the alias as text and send it in hex; every read names the keystore `system` | a caller that passed the hex form itself uses `Hexalias='…'` in `sap_cpi_get_entity` |
  | `sap_cpi_manage_partner_directory`, `parameters` | reads string parameters, or binary ones with `parameterType: "binary"`; `get` needs `pid` and `id` | pass `id` |
  | the same, `authorized_users` | `get` needs the user name in `id` | pass `id` instead of `pid` |
  | the same, `alternative_partners` | `get` needs `agency`, `scheme` and `id` | pass all three as text |
  | the same, `partners` | `get` picks the partner from SAP's list; an unknown one answers `[UPSTREAM_NOT_FOUND]` | nothing |
  | `sap_cpi_manage_runtime_artifact`, `get_error_info` | returns the error itself, not the metadata of the error | read SAP's JSON error |
  | `sap_apim_get_analytics` | asks SAP's analytics service at its published address, in UTC unless `timeZone` is set | nothing |
  | `sap_apim_manage_product`, `publish` | reads the product and updates it in a batch, the form SAP publishes; answers `{ success, publishedProduct }` | the service key also needs to read products |
  | `sap_apim_manage_proxy`, `sap_apim_manage_product` and `sap_apim_manage_application`, lists of linked objects | read together with their parent; same result | nothing |
  | `sap_oc_manage_formula`, `set_active` and `delete_instance` | need `formulaId` | pass it |
  | `sap_oc_get_usage_analytics`, `activity`, `statuses` and `times` | need `from` and `to` | pass both |
  | `sap_ia_get_entity` | `navigationProperty` must be one SAP publishes for the entity; the error lists them | use one of them |
  | `sap_eic_query_entities` and `sap_eic_manage_partner_directory` | read the partner directory at the local API access. SAP offers no changes there, so they answer `[NOT_AVAILABLE]` | to change it, run a deployment with SAP's cloud access in `SAP_EIC_URL` |

- **The message diagnostics no longer take silence for health or a log of errors for failure.**

  | Tool | Change | *Migrate* |
  |---|---|---|
  | `sap_cpi_get_process_health` | a started flow without messages is `no_messages`, not `healthy` | handle the new verdict; it is no alarm and no all-clear |
  | the same | messages in `RETRY` make the verdict at least `degraded`, and `lastFailure` can describe an escalated or retried message | read `lastFailure.status` |
  | the same, and `sap_cpi_summarize_failures` | `failureRate` is `null`, not 0 or 1, when SAP's log doesn't hold the messages that succeeded: without any message, and at log level `ERROR` | expect `null`; `basis.notes` says why |
  | `sap_cpi_summarize_failures` | lists flows with escalated or retried messages too, the most affected first. `failed`, `lastError`, `lastMessageGuid`, `firstFailure` and `lastFailure` still describe failed messages only, and `complete` covers all three statuses | a flow can have `failed: 0` |
  | both | error texts keep their first 300 and last 500 characters, because a Java exception names its root cause last; before, the first 400 | nothing, unless you compare texts: use `fingerprint` |
  | `sap_cpi_find_messages_by_business_key` | `complete` is also `false` when a custom header search found more messages than `top` | raise `top` |
  | `sap_cpi_check_expiring_security_material`, `sap_cpi_get_inbound_access_log` and the tools above | follow SAP's link where SAP cuts a long list (up to 5,000 entries) | nothing |
  | `sap_cpi_get_process_health` and `sap_cpi_summarize_failures` | a count from SAP that isn't a number is an `[UPSTREAM_INVALID_RESPONSE]`; before, it counted as 0 | nothing |

- **What a tenant doesn't have is no longer an SAP error or an empty list.**

  | Tool | Change | *Migrate* |
  |---|---|---|
  | `sap_cpi_query_entities`, `sap_cpi_get_entity`, `sap_cpi_manage_security_material` and `sap_export_get` on certificate-to-user mappings, with a Cloud Foundry host in `SAP_CPI_URL` | answer `[NOT_AVAILABLE]` without a request, because SAP offers them on Neo only. `sap_export_get` does the same for every resource that SAP marks for the other environment | leave the call out on Cloud Foundry |
  | `sap_cpi_check_expiring_security_material` | doesn't ask a Cloud Foundry tenant for these mappings; the result is the same | nothing |
  | `sap_cpi_get_inbound_access_log` | where SAP has no log files to offer, answers `[NOT_AVAILABLE]` and says what to check instead; before, `[UPSTREAM_NOT_FOUND]` or `[UPSTREAM_ERROR]`. An empty list comes with the same advice in `basis.notes` | handle the code |
  | the same | a log file in a format the tool can't read is an `[UPSTREAM_INVALID_RESPONSE]`, not lines of garbage | nothing |

- **A web page is no answer from SAP.** With a wrong address or behind a logon page, SAP answers with
  HTML and status 200. Tools reported that as success; now it is an `[UPSTREAM_INVALID_RESPONSE]`.
  *Migrate*: nothing, unless a tool "worked" with such an address: correct the address.
- **The prompt `cpi-troubleshoot-failed-messages`** starts from the diagnostic tools.
- **The README** promises what the tools do.
- **`tools/list` changes** for `sap_cpi_get_entity`, `sap_cpi_manage_designtime_artifact`,
  `sap_cpi_manage_data_store`, `sap_cpi_manage_partner_directory`,
  `sap_cpi_get_message_processing_logs`, `sap_cpi_find_messages_by_business_key`,
  `sap_cpi_summarize_failures`, `sap_cpi_get_process_health`, `sap_apim_get_analytics`,
  `sap_apim_manage_certificate_store`, `sap_oc_get_usage_analytics`, `sap_eic_manage_data_stores` and
  `sap_eic_manage_partner_directory`: the added parameters and statuses, and descriptions.
  *Migrate*: a client that compares the list with a stored copy takes a new copy.
- **CSRF tokens** are fetched with `GET`, not `HEAD`, from the root of the service that a change goes
  to, one per service. Integration Assessment is asked for one only after it refuses a change for
  lack of a token.
  *Migrate*: nothing at SAP. A stub of SAP in your own tests has to answer that `GET`.
- **Example base URLs** of API Management and Integration Assessment in `.env.example`, the README and
  the registry entry were wrong.
  *Migrate*: take the address from the service key: `url` for API Management, `entities` for Integration
  Assessment, whose `url` is the token server
  ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integration_Assessment/creating-service-instance-and-service-key-to-enable-api-calling-749897f.md)).
  An `SAP_APIM_URL` that ends in `/apiportal/api/1.0` keeps working; remove `/api/v1` from the end of an
  `SAP_IA_URL`.
- [ADR 0011](docs/adr/0011-per-user-identity-toward-sap.md) is decided: a deployment calls each SAP
  service with one technical identity. Deployments for a wide audience run read-only, write access
  goes to a separate deployment whose service keys carry only the roles its callers may use, and
  token exchange toward SAP is evaluated per service when a requirement appears.

### Deprecated

- Calls for which SAP publishes no request. They answer `[NOT_AVAILABLE]`, stay in the schemas for now
  and may be removed in the next major version:
  - `sap_cpi_query_entities` with `IntegrationDesigntimeArtifacts`. Use `sap_cpi_manage_package` with
    `list_artifacts`.
  - `sap_cpi_get_entity` with `Partners`. Use `sap_cpi_manage_partner_directory`.
  - `sap_apim_query_entities` with `Subscriptions` and `RatePlans`.
  - `sap_apim_manage_certificate_store` with `list_certificates`.

### Removed

- `src/generated/`, its generator `scripts/generate-types-and-metadata.ts`, `npm run generate` and
  the generator's development dependencies (`openapi-typescript`, `swagger2openapi`,
  `@types/swagger2openapi`). Nothing imported the generated types, and since 2.0.0 they were neither
  compiled nor shipped ([ADR 0010](docs/adr/0010-generated-code-and-sse.md)). `specs/` stays as the
  reference for the requests the tools send.

### Fixed

- **Texts and messages that contain HTML arrive whole.** An error text that quotes the web page of a
  receiver was replaced by the page's title, and so was the body of a stored or consumed message, even
  when `sap_em_consume_message` then acknowledged and so removed it. A body that looks like an OData
  answer (`d`, or a list named `value`) lost that envelope and everything after 50 entries.
  *Migrate*: a client that expects the shortened body gets the whole one.
- `hono` 4.13.27 in the lockfile and so in the image, for
  [GHSA-fchq-xxfc-3c5m](https://github.com/advisories/GHSA-fchq-xxfc-3c5m) (low). The server doesn't use
  the AWS Lambda adapters that the advisory is about.

## [3.0.0] - 2026-12-19

MCP 2026-07-28, and safer for agents: clients of the new protocol revision connect without a
session, a caller is offered only the tools and actions it may use, message bodies are off by
default, five diagnostic tools answer operations questions in one call, every SAP request is logged
with its caller, and requests to SAP are rate-limited. Defaults change; read the *Migrate* notes
under Changed.

### Added

- **MCP 2026-07-28** on HTTP and STDIO, next to the earlier revisions
  ([ADR 0012](docs/adr/0012-major-dependency-upgrades.md)). A client of 2026-07-28 sends
  self-contained requests: no `initialize`, no session, the `Mcp-Method` and `Mcp-Name` headers name
  the method and the tool. Each HTTP request is served by a server built for its caller, so any
  replica answers it; a request whose headers and body disagree is refused with 400 (JSON-RPC
  error -32020) before any tool code runs. Authentication, scopes, the tool list per caller, audit,
  correlation and trace ids, cancellation and both rate limits apply per request. Clients that open
  with `initialize` are served as before. Tested with the MCP SDK's own client; not run against a
  third-party client or gateway that speaks 2026-07-28.
- **`MCP_LEGACY_PROTOCOL=reject`** serves MCP 2026-07-28 only, on HTTP and STDIO: a client of an
  earlier revision gets the unsupported-protocol-version error, and no session is created. The
  default `serve` keeps those clients working.
- **Five diagnostic tools for Cloud Integration.** They only read and return short, structured
  results instead of raw OData:
  `sap_cpi_find_messages_by_business_key` (by application message ID, correlation ID, message GUID
  or a custom header property), `sap_cpi_summarize_failures` (failures of a time window grouped by
  integration flow, with the latest error text), `sap_cpi_get_process_health` (deployment status,
  message counts, failure rate and a verdict for one integration flow),
  `sap_cpi_check_expiring_security_material` (certificates, key pairs and certificate-to-user
  mappings that expire soon) and `sap_cpi_get_inbound_access_log` (inbound calls from the HTTP
  access log, for example every refused call). Error texts and log lines are shortened and their
  query strings masked; trace logs are never read. Not verified against a real SAP tenant; the
  requests follow SAP's published API definitions
  ([ADR 0013](docs/adr/0013-tool-visibility-and-payload-access.md)).
- **Token options for Microsoft Entra ID and similar issuers** (HTTP transport):
  `MCP_AUTH_SCOPE_CLAIMS` (claims that carry scopes, default `scope,scp`; add `roles` for app
  roles), `MCP_AUTH_SCOPE_PREFIX` (for scope names requested as `api://<application id>/sap.read`),
  `MCP_AUTH_SUBJECT_CLAIM` (the claim that names the caller, for example `oid`) and
  `MCP_AUTH_ALLOWED_CLIENTS` (the client applications whose tokens are accepted, compared with
  `client_id`, `azp` or `appid`). The defaults keep the behaviour of 2.1.0. Tested with tokens in
  Entra's claim layout from a local test issuer, not against an Entra tenant.
- **One log record per SAP request** (`sap.request`): method, path with masked query, status,
  attempt and duration, together with the tool, the caller (`subject`, `clientId`) and the
  `correlationId` and `traceId` of its tool call. `tool.call` and `audit` records carry the same
  caller and ids, so one id links a client's call, this server's records and SAP's logs. Resource
  reads are logged the same way and now send `X-Correlation-ID` too.
- **A W3C `traceparent` on every SAP request, also without a tracing SDK**: the caller's, when the
  request carries one, otherwise a new one per tool call.
- **Request rate limit per SAP service**: `SAP_RATE_LIMIT_PER_MINUTE` (default 600, `0` turns it
  off) with `SAP_RATE_LIMIT_BURST` (default 50). A request waits for its slot; when the wait would
  be longer than `SAP_TIMEOUT_MS` it is refused with `[RATE_LIMITED]` without calling SAP. When SAP
  answers 429, every request to that service is held back until its `Retry-After` has passed, not
  only the one that received it. Metric `sap_rate_limit_events_total`, log event `sap.rate_limit`.
- **Audit records for calls to tools and actions that are not offered to the caller**
  (`offered: false`), and for payload calls refused by the export tool.
- **Guides**: [identity providers and gateways](docs/gateways.md) (Microsoft Entra ID, Azure API
  Management, the MCP Gateway of SAP Integration Suite) and a
  [responsibilities section](docs/operations.md#11-responsibilities) in the operations runbook: what
  this project maintains, what the operator owns, and where the server stands on SAP's requirements
  for third-party MCP servers.

### Changed

- **Calls that return message bodies, attachments or stored entries are off by default.** Affected:
  `sap_em_consume_message`; the actions `get_entry_payload` and `get_attachment_payload` of
  `sap_eic_manage_message_store`, `get_entry_payload` and `get_variable_payload` of
  `sap_eic_manage_data_stores` and `get_message_payload` of `sap_eic_manage_messaging_queues`; and
  `$value` paths of messages, attachments, stored entries and log files in `sap_export_get`. They
  answer `[PAYLOAD_ACCESS_DISABLED]` before any request to SAP. Metadata, headers and error texts
  are not affected.
  *Migrate*: set `MCP_ALLOW_PAYLOAD_ACCESS=true` where that data may enter the model's context.
- **A caller is offered only the tools and actions it may use.** With `MCP_TOOL_PROFILE=read-only`,
  or with a token that has less than the destructive scope, the actions a caller may not use are
  left out of the `action` values in `tools/list`, tools with nothing left are not listed, and the
  annotations describe what is left. A call to something that is not listed is answered by the
  protocol layer ("tool not found" or "invalid arguments") instead of `[FORBIDDEN_BY_PROFILE]` or
  `[INSUFFICIENT_SCOPE]`, and is audited. A caller with every right sees the same tools as in 2.1.0.
  On HTTP the list follows the token that opens the session; a client that later gets a token with
  more scopes has to open a new session to see more (in stateless mode the next request is enough).
  *Migrate*: nothing for callers with full rights. To list every tool and action for every caller
  again and keep the former error codes, set `MCP_TOOL_VISIBILITY=all`; each call is checked in
  both modes. A gateway that caches `tools/list` must not share the list between callers.
- **Requests to each SAP service are limited to 600 a minute by default**, after a burst of 50.
  *Migrate*: batch jobs that need more set `SAP_RATE_LIMIT_PER_MINUTE` to the limit of their tenant,
  or to `0` to turn the limit off.
- The audit record of a refused call names its `clientId`, `correlationId` and `traceId`. A payload
  call refused by the export tool counts as `denied`, not as `error`, in logs and metrics.
- **MCP SDK 2 and the Zod 4 API** replace `@modelcontextprotocol/sdk` 1.32 and `zod/v3`. Tool names,
  parameters, descriptions and response envelopes are unchanged, and the published input schemas
  equal those of 2.1.0 keyword for keyword, with two exceptions: `inputSchema.$schema` names JSON
  Schema 2020-12 (the dialect MCP specifies) instead of draft-07, and tools no longer carry
  `execution: { taskSupport: "forbidden" }`, which meant what its absence means.
  *Migrate*: nothing, unless a client compares the `$schema` value.
- **A call to a tool that is not offered to the caller** is answered with the JSON-RPC error
  -32602 ("Tool … not found"), as the MCP specification asks, instead of a result with
  `isError: true`. It is still audited, and no request reaches SAP.
  *Migrate*: a client that expected an error result for such a call handles the protocol error.
- **STDIO**: the `server.connected` record is written when the client's first message arrives, not
  at process start (`server.started` marks the start), and only clients of the earlier revisions
  receive it as a log notification: MCP logging is deprecated in 2026-07-28.
- A server built for a single request (MCP 2026-07-28, `MCP_STATELESS=true`) writes its
  registration lines (`server.lifecycle`) at debug level, so that they are not repeated with every
  request. Diagnostics of the MCP SDK go to the structured log on stderr (`sdk.diagnostic`) instead
  of the console.
- Dependencies: `@modelcontextprotocol/server`, `/node` and `/express` replace
  `@modelcontextprotocol/sdk`; the production closure shrinks from 96 to 79 packages. The SDK is
  licensed Apache-2.0 from version 2 (MIT before), like this project.

### Fixed

- README: `sap_cpi_manage_data_store` was described as reading message payloads. It returns entry
  metadata only.

## [2.1.0] - 2026-12-19

Several replicas without session affinity, acknowledgement of Event Mesh messages, a Kubernetes
example, and `.env` files read by Node.js itself. Check the *Migrate* note under Changed if your
`.env` file uses `KEY: value` lines or `\"` in double quotes.

### Added

- **`sap_em_acknowledge_message`** acknowledges a message that `sap_em_consume_message` returned,
  by queue name and `messageId`, which removes it from the queue. Since 2.0.0, consuming leaves a
  message in the queue by default; there was no way to remove that message afterwards. The tool is
  destructive (scope `sap.destructive`, rejected by the read-only profile). Not verified against a
  real SAP tenant; the request follows SAP's published messaging API.
- **Stateless HTTP** (`MCP_STATELESS=true`, [ADR 0004](docs/adr/0004-scale-out-and-session-model.md)):
  every request is served without a session, so several replicas can serve one client without
  session affinity. `GET` and `DELETE /mcp` then answer 405, log notifications reach the client
  only on the stream of their request, and a client cancels a call by closing its request. The
  default stays stateful.
- **The test suite also runs on Windows and macOS** in CI.
- **Kubernetes example** ([`deploy/kubernetes`](deploy/kubernetes/README.md)): two stateless
  replicas in a namespace that enforces the restricted Pod Security Standard, with probes, a
  preStop pause, a PodDisruptionBudget and a NetworkPolicy. CI deploys it to a kind cluster.
- **Release steps** for maintainers in CONTRIBUTING.md, and the MCP Registry entry in the README.

### Changed

- **`.env` files are read with Node.js's built-in parser** (`util.parseEnv`) instead of dotenv,
  which is no longer a dependency. `DOTENV_CONFIG_PATH`, `DOTENV_CONFIG_ENCODING` and
  `DOTENV_CONFIG_OVERRIDE` work as before, and variables already set still win. The parser reads
  dotenv's syntax the same way (quotes, multi-line values, comments, `export`, CRLF, a byte order
  mark) on Node.js 22, 24 and 26, with two exceptions: `KEY: value` lines are ignored, and in a
  double-quoted value `\"` does not escape the quote.
  *Migrate*: write `KEY=value`, and put values that contain `"` in single quotes.

## [2.0.1] - 2026-12-19

Security release for the container image. The server code is the same as in 2.0.0.

### Security

- **The container image no longer contains npm, npx, Corepack or Yarn.** The npm copy bundled with
  the Node.js base image includes `tar` 7.5.22, which has 22 high-severity advisories, and no npm
  release with a fixed `tar` exists yet. The server never runs npm, but image scanners report the
  2.0.0 image. The files are now in no layer of the image.
  *Migrate*: a derived image that runs `npm` or `npx` inside this image must install in a build
  stage and copy the result; see section 9 of the [operations runbook](docs/operations.md).
- **Node.js 24.24.0 in the image** (2.0.0 has 24.23.0). It contains the fixes of the Node.js
  security release of 2026-12-07, four of them rated high. If you run the npm package, update your
  own Node.js 24 to 24.24.0 or later.

### Added

- The server is listed in the [MCP Registry](https://registry.modelcontextprotocol.io) as
  `io.github.ridvanpolat/sap-integration-suite-mcp-server` (`server.json`, `mcpName` in
  `package.json`). The npm release workflow publishes the entry after the package, with the
  workflow's GitHub identity and a pinned, checksum- and signature-verified publisher.
- A weekly scan of the published image (`latest`) reports fixable high and critical findings to
  code scanning and fails the run, so advisories published after a release are noticed.

### Changed

- The image is assembled from a prepared root filesystem in an empty image (62.2 MB instead of
  70.5 MB).
- CI inspects the built image (no npm, Corepack or Yarn; unprivileged user) and starts it with a
  read-only root filesystem, all capabilities dropped and `no-new-privileges` before scanning it.
- CI verifies the registry signatures and provenance attestations of all installed packages
  (`npm audit signatures`).
- Dependabot proposes new npm and GitHub Actions releases only once they are 7 days old; security
  updates are not delayed.
- `docs/dependencies.md` no longer repeats installed and latest versions, which were out of date
  after every dependency update; a test keeps its entries in step with `package.json`.

## [2.0.0] - 2026-12-01

Hardening release. Tool names, parameters and success-result shapes are unchanged, except for one
default (`autoAcknowledge`, below); this is verified against golden snapshots of `tools/list` and of
the outbound request of every tool action. Behaviour that clients or operators can observe changed
as listed under **Breaking**; each entry has a migration step.

### Breaking

- **The HTTP+SSE transport is removed** (`dist/sse.js`, `npm run start:sse` and the `/sse` and
  `/messages` endpoints). *Migrate*: start Streamable HTTP (`dist/streamable-http.js`, default port
  3001) and point clients at `/mcp`.
- **The HTTP transport fails closed.** Streamable HTTP refuses to start unless inbound
  authentication is configured (`MCP_AUTH_ISSUER`, `MCP_AUTH_AUDIENCE`) or
  `MCP_ALLOW_UNAUTHENTICATED=true` is set. Unauthenticated requests receive `401` with a
  `WWW-Authenticate: Bearer resource_metadata=…` challenge.
  *Migrate*: configure your OIDC issuer and audience, and give clients tokens with the
  `sap.read` / `sap.write` / `sap.destructive` scopes they need — or set the opt-out explicitly.
- **Loopback bind by default.** `HOST` now defaults to `127.0.0.1` (was `0.0.0.0`). The container
  image sets `HOST=0.0.0.0`. *Migrate*: set `HOST=0.0.0.0` when running outside the image on a
  network interface.
- **CORS off by default and foreign origins refused.** No `Access-Control-Allow-*` headers unless
  `MCP_CORS_ORIGINS` lists origins; requests to MCP endpoints with any other `Origin` receive 403.
  *Migrate*: list browser origins in `MCP_CORS_ORIGINS`.
- **Host header validation.** On loopback binds only localhost names are accepted; set
  `MCP_ALLOWED_HOSTS` for other hostnames. Probes (`/health`, `/livez`, `/readyz`) are exempt.
- **HTTPS-only SAP and token URLs.** `http://` URLs are rejected at start-up except for loopback
  hosts. *Migrate*: use `https://`.
- **Secrets masked in tool output.** Credential-like fields (passwords, secrets, API keys, tokens,
  `app_key`) and API Management Key-Value Map values are returned as `[REDACTED]`;
  `sap_apim_manage_application` `get_api_key` returns key metadata with the key masked.
  *Migrate*: set `MCP_REDACT_SECRETS=false` if your model deployment is approved for secrets.
- **Error results carry a stable code prefix**, e.g. `[UPSTREAM_NOT_FOUND] SAP API Error [404 …]`.
  Argument errors read `[INVALID_REQUEST] …` instead of `Unexpected error: …`; upstream errors show
  `Path:` (query values masked) instead of the full `URL:`. *Migrate*: match on the code, not on
  the full text.
- **Logs are JSON lines on stderr** instead of `[MCP-INFO] text`, and the `data` of MCP log
  notifications is an object (`{ "event": "server.connected", … }`) instead of a sentence.
  *Migrate*: update log parsers and clients that show `data` as text.
- **`/health` no longer reports `activeSessions`.** Use the metrics endpoint for session counts.
- **Key predicates are validated.** Ids that contain `=` or are wrapped in parentheses must be
  well-formed OData key predicates; malformed ones are rejected with `[INVALID_REQUEST]` instead of
  being pasted into the URL. Navigation properties (`sap_ia_get_entity`) may contain letters, digits,
  `_`, `$`, `-` and `/` only. Path segments `.` and `..` are rejected.
- **Event Mesh messages stay in the queue.** `sap_em_consume_message` no longer acknowledges a
  message by default, so reading it does not remove it. *Migrate*: pass `autoAcknowledge: true`
  where the message should be removed.
- **Retries and limits.** GET/HEAD requests are retried up to 3 times on network errors, 429, 502,
  503 and 504; responses above 16 MiB and malformed JSON success bodies now fail
  (`[PAYLOAD_TOO_LARGE]`, `[UPSTREAM_INVALID_RESPONSE]`); result text above 1 MiB is truncated
  with a note. *Migrate*: tune `SAP_RETRY_MAX_ATTEMPTS`, `SAP_MAX_RESPONSE_BYTES` and
  `MCP_MAX_RESULT_BYTES`.
- **Default limits.** New: 600 requests per minute and 20 sessions per client (HTTP), 8 concurrent
  tool calls per session, 16 concurrent SAP requests per domain with a queue of 64, and a circuit
  breaker that opens after 5 consecutive failures. *Migrate*: raise `MCP_RATE_LIMIT_PER_MINUTE`,
  `MCP_MAX_SESSIONS_PER_CLIENT`, `MCP_MAX_CONCURRENT_TOOL_CALLS`, `SAP_MAX_CONCURRENCY`,
  `SAP_MAX_QUEUE` or `SAP_CIRCUIT_FAILURE_THRESHOLD`; `0` disables all of them except the session
  quota and the queue.
- **Node.js 24 or later** (`engines`). CI, the container image and the typings use the same line.
  *Migrate*: upgrade Node.js; npm warns about the engine mismatch on older versions.
- **Library surface.** `src/app.ts` no longer exports a `server` singleton created at import time;
  call `createServer()`. The `setXClient` hooks of the domain modules were removed; domain modules
  take a `DomainContext` (see `createDomainContext`). The package no longer ships source maps,
  declaration files or `dist/generated`.

### Added

- OAuth 2.0 resource-server support for the HTTP transport: JWT validation against the issuer's JWKS
  (OIDC or RFC 8414 discovery, exact issuer match), audience binding, algorithm allowlist,
  hierarchical scopes, RFC 9728 Protected Resource Metadata, subject-bound sessions, per-client
  session quota and rate limit.
- MCP tool annotations on every tool; `MCP_TOOL_PROFILE=read-only`; per-call scope enforcement;
  `SAP_EM_WEBHOOK_ALLOWED_HOSTS` for Event Mesh webhook endpoints.
- Upstream resilience: deadlines covering headers and body, MCP cancellation propagated to SAP,
  retries with exponential backoff, full jitter and `Retry-After`, one token refresh on 401,
  per-domain circuit breaker and bulkhead, per-session concurrency limit, byte limits.
- Observability: structured logs, audit records for write and destructive calls,
  `X-Correlation-ID` on SAP requests, OpenTelemetry spans (tool and upstream) with W3C trace
  context, Prometheus metrics on `MCP_METRICS_PORT`, `/livez` and `/readyz` (`degraded` when a domain
  circuit is open or a domain failed to load), graceful drain on SIGTERM.
- `bin` entries (`sap-integration-suite-mcp-server` and `-http`), `files` allowlist.
- Opt-in `sap_export_get` tool for automated pipelines (versioned 1.1.0 in the repository, not
  published before).
- CI (lint, type checks, formatting, coverage gates, build, audit, pack, secret scanning,
  dependency review, CodeQL, container build with Trivy scan and CycloneDX SBOM); release
  workflows depend on CI; actions pinned to commit SHAs; Dependabot; image provenance attestation.
- Documentation: ADRs, operations runbook, generated tool reference, performance budgets,
  dependency decision log, SECURITY.md, CONTRIBUTING.md.

### Changed

- Domain manifest (`src/core/domains.ts`) is the single list of domains; per-domain clients are
  created once per process by `createRuntime()` and shared by all sessions.
- Domain modules split into tool-group files; tools registered with `registerTool()`; resources
  and prompts with `registerResource()` / `registerPrompt()`.
- The SAP client is split into URL, transport, resilience, auth, CSRF, codec and response units.
- Zod upgraded to 4.6.7 (the application uses the `zod/v3` API, so published schemas are
  unchanged); MCP SDK declared as `^1.32.2`; `yaml` moved to devDependencies; `jose` and
  `@opentelemetry/api` added as runtime dependencies.
- `serverInfo.version` reports the package version (was hard-coded `1.0.0`).
- The container image pins its base by digest, applies Alpine security updates while building,
  installs production dependencies with `npm ci --omit=dev`, runs under `tini`, declares a health
  check and supports a read-only root filesystem. Release images are built without a layer cache.

### Fixed

- Key predicates, path segments and OData `$filter` literals are validated, encoded and escaped.
- Absolute URLs with credentials attached are only followed to the configured origin.
- Base URLs that already end with the service path (`/apiportal/api/1.0`, `/elements/api-v2`) no
  longer produce duplicated paths.
- `createServer({ config })` now uses the passed configuration for the SAP clients (they read
  `process.env` before).
- Event Mesh publishing and consuming send the `x-qos` header that SAP requires: 0 for publishing to
  queues and topics, 1 for consuming, so that a message stays in the queue until it is acknowledged.
- The `oc-troubleshoot-instance` prompt accepts its `instanceId` argument (MCP prompt arguments are
  strings; it failed for every client).
- `.env` loading can no longer write to stdout: with `DOTENV_CONFIG_DEBUG=true` or
  `DOTENV_CONFIG_QUIET=false`, dotenv printed diagnostics to stdout and corrupted the STDIO stream.
  `DOTENV_CONFIG_PATH`, `DOTENV_CONFIG_ENCODING` and `DOTENV_CONFIG_OVERRIDE` still work; the
  dotenv vault (`DOTENV_KEY`) is no longer read.
- Request deadlines cover response bodies and the OAuth2 token call; the CSRF GET fallback no longer
  reuses an aborted signal; a failed token or CSRF refresh is not cached; invalidation no longer
  discards a concurrently refreshed token.
- Production dependency advisories: cross-spawn (critical, Windows only, GHSA-ghv9-86vm-4v8m; the
  server does not use it), body-parser (high), zod (high, GHSA-mrhx-c7xc-m3w5), fast-uri, ip-address,
  qs, hono and @hono/node-server (moderate).

### Security

See [SECURITY.md](SECURITY.md) for the disclosure process and
[docs/adr/0002](docs/adr/0002-inbound-authentication-http.md) for the HTTP security model.

## [1.0.8] - 2026-10-12

- GitHub Actions workflow publishing container images to GHCR.
