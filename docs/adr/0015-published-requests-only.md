# ADR 0015 — Published requests only

- Status: Accepted. The rule for query options in section 1 changed on 2026-12-30, after the first run against a tenant
- Related: ADR 0001 (domain manifest), ADR 0007 (error model), ADR 0010 (`specs/` as the reference), ADR 0013 (diagnostic tools)

## Context

[SAP's API Policy](https://help.sap.com/doc/sap-api-policy/latest/en-US/API_Policy_latest.pdf)
(v.4.2026a, sections 1.1 and 1.2) allows customers and third parties to call published APIs only:
those listed on the SAP Business Accelerator Hub or named in SAP's product documentation. It asks them
to verify that each endpoint they use is one. `specs/` holds SAP's definitions of the APIs this server
uses, 923 operations in 38 files, and the tools were written against them. Nothing checked that they
still agree. The tests stub SAP, and a stub answers whatever URL a tool asks for.

A comparison of every request the tools can send with those definitions found requests that SAP
doesn't publish in 20 tools:

- wrong or incomplete keys (data store entries, variables, alternative partners, keystore entries);
- paths that don't exist (`/Parameters`, `…/AnalyticsService/Results`,
  `/formulas/instances/{id}/active`);
- operations SAP offers only in another form, such as publishing an API product, which SAP publishes
  as part of a batch;
- required query options that were never sent (`keystoreName`, `from` and `to`);
- a whole service at the wrong root: the partner directory of Edge Integration Cell.

It also found two faults outside the tools. The CSRF handshake started with `HEAD` where SAP documents
`GET`, and asked Edge Integration Cell for its token outside the published service. And the example
base URLs of API Management and Integration Assessment led published paths to the wrong place.

Such a request fails at the customer, or works by accident until SAP changes it. Either way the
operator answers for it.

## Decision

### 1. A conformance test compares every request with SAP's definitions

`tests/conformance/` is part of `npm run verify`. It runs every tool with generated arguments, the
same cases as the characterization tests, plus hand-written cases for requests that depend on an
earlier answer, and reads every resource. It uses the tools added after Phase 0 too. Each request
that leaves the server must match an operation in `specs/`:

| Compared | Rule |
|---|---|
| Service | The path starts at a service root the definition names for a tenant. The public sandbox has other roots and doesn't count. |
| Path and method | Equal, segment by segment. |
| Keys | The same key names in any order; a single key may be sent without its name. Text keys are quoted, others are not. Keys that SAP names `Hex…` hold hex digits. |
| Query options | Every option SAP requires is present. Every option the server adds itself is offered for that operation, and so is its value where SAP lists them, as for fields and orders. |
| Batch | Each request inside a `$batch` matches one that SAP shows for that batch. |
| CSRF handshake | A `GET` of the service root the write goes to, where SAP publishes the token. |

Until 4.1.0 an option also passed if SAP documents it for the whole API. That isn't enough: SAP's
[page about query options](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md) says itself that not every resource takes
each of them. The first run against a tenant found three requests with such an option, and SAP answered
each with 501: `$expand` for a list of messages and for the runs of a message, and `$select` for the
packages. The server doesn't send them any more.

Three checks keep the test honest. Every line in `src/domains/` that sends a request must be reached,
so a new tool without a case fails the test. The test proves on planted wrong requests that it notices
them. And the service roots, CSRF rules, key names and navigation properties written down in `src/`,
and the example base URLs in the documentation, are compared with the definitions too.

Not compared: request bodies, and query options that a caller passes on (`filter`, `expand`, …).
SAP answers those with an error of its own when they don't fit.

### 2. An exception needs a reason and a link

A request outside `specs/` needs an entry in `tests/conformance/exceptions.ts` that says why it is
sent and links to SAP's documentation. An entry that no request uses fails the test. There are three:

| Request | Reason |
|---|---|
| `GET /MessageProcessingLogs('{MessageGuid}')/Runs` | Part of the data model and of the example answers in SAP's definition, but not listed as an operation. Sent without an option. |
| `GET /MessageProcessingLogCustomHeaderProperties` with `$expand=Log` | Documented by SAP as the way to search logs by a custom header. |
| `GET /apiportal/api/1.0/Management.svc/VirtualHosts` | Documented by SAP as the way to read a virtual host's ID. |

The same goes for a query option that SAP documents for one operation only, and not in its definition. There is one:

| Option | Reason |
|---|---|
| `filterCustomHeaderProperties` of `GET /MessageProcessingLogs` | Documented by SAP as the way to filter the list of messages by a custom header. The server doesn't send it to `/$count`, for which SAP doesn't mention it ([ADR 0027](0027-messages-of-one-interface.md)). |

### 3. What SAP doesn't offer is refused, with the reason

Two answers, both before the request is sent:

- **`INVALID_REQUEST`** when the request exists but a key is missing. The message names the missing
  parameter. Tools get optional parameters for the keys they lacked.
- **`NOT_AVAILABLE`**, a new error code (ADR 0007), when SAP offers no such request. The message says
  why and names the alternative, if there is one. The action stays in the tool's schema, so the public
  contract doesn't change, and the CHANGELOG deprecates it.

`NOT_AVAILABLE` applies to:

| Tool and action | Why |
|---|---|
| `sap_cpi_query_entities` on `IntegrationDesigntimeArtifacts` | SAP lists artifacts per package. |
| `sap_cpi_get_entity` on `Partners` | SAP offers the list and the deletion of a partner, not one partner. |
| `sap_apim_query_entities` on `Subscriptions` and `RatePlans` | Not published for the API portal, the host in `SAP_APIM_URL`. |
| `sap_apim_manage_certificate_store`, `list_certificates` | SAP publishes the stores, not their certificates. |
| `sap_eic_manage_partner_directory`, every change, with the API virtual host in `SAP_EIC_URL` | Local access is read only. SAP publishes changes through its cloud access, `https://<API host>/location/<runtime location>`; with that address in `SAP_EIC_URL` they work. |

SAP offers some resources in one environment of SAP BTP only and marks them in its definitions:
certificate-to-user mappings and secure parameters in Neo, archiving and the state of External Logging
in Cloud Foundry. When the host name shows the other environment, the request is not sent and the
answer is `NOT_AVAILABLE` too. Behind a gateway or a custom domain the host doesn't show it; then SAP
answers.

Some tools give `NOT_AVAILABLE` after asking SAP:

- SAP documents the Log Files API, which `sap_cpi_get_inbound_access_log` reads,
  [for Neo only](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ci/Development/log-files-neo-environment-93bc372.md),
  while its definition names no environment. The tool therefore asks every tenant. When SAP answers that
  there is no such resource, it says where to look instead.
- SAP blocks the download of integration content at present, and has no earlier versions of an
  artifact. The tools that read content say which of the two it is
  ([ADR 0022](0022-reading-the-content-of-artifacts.md)). A deployment of a version that SAP doesn't
  have is refused as well ([ADR 0024](0024-checking-and-handing-over.md)).

Some lists can't be filtered at SAP: data stores, their entries, variables and partners. The server
reads such a list, at most five pages of SAP's 1,000 entries, filters it itself, and says so when
there is more.

### 4. The manifest names the published services

The domain manifest (ADR 0001) lists each domain's service roots, how each hands out CSRF tokens, and
the resources SAP offers in one environment only. A test compares that last list with the marks in
SAP's definitions. Four things follow from the manifest:

- **Guard.** The HTTP client refuses a request outside the published services of its domain, or to a
  resource of the other environment, with `NOT_AVAILABLE` before it is sent, whichever tool or resource
  asks for it.
- **Base URL.** A configured URL may be the host, or end inside a service path as SAP's service keys
  and older examples do (`…/apiportal/api/1.0`). The server removes the part that belongs to a
  service root and keeps a gateway prefix in front of it.
- **CSRF token.** Each service has its own token, fetched with `GET` at its root. Integration
  Assessment's definitions don't mention a token, so the server asks for one only when SAP refuses a
  write with `X-CSRF-Token: Required`.
- **Export tool.** `sap_export_get` takes its path from the caller, so no test can check it. The guard
  keeps it inside the published services of a domain. Which resources inside them are read is the
  caller's choice and the operator's responsibility, see
  [sap-api-policy.md](../sap-api-policy.md). The tool stays off by default.

## Alternatives considered

- **Check whole requests at run time**, against an index of operations shipped with the server,
  instead of the service roots only. It would cover the export tool completely. It also adds a data
  file of 923 operations and a matcher to every deployment, to catch what a test catches before a
  release. Kept as an option.
- **Compare with SAP's definitions by hand at each release.** That is how the current state came
  about.
- **Remove the actions that SAP doesn't offer.** Clients pin tool schemas, and a missing enum value
  tells a caller less than an answer with the reason.
- **Keep requests that seem to work.** SAP may change or block an unpublished request without
  notice, and its policy forbids using it.

## Consequences

- Calls that failed at SAP now fail in the server, faster and with a reason. Calls that need an
  additional key ask for it. The CHANGELOG lists each case with a migration note.
- Every new tool needs a case in the conformance test and an operation in `specs/`, or an exception
  that a reviewer can judge.
- Updating `specs/` can fail the test. That is its purpose.
- Publishing an API product reads the product first, because the published `PUT` replaces the whole
  entity.

## What a tenant has shown, and what is open

On 2026-12-30 `scripts/verify-tenant.ts` ran the read actions of version 4.1.0 for Cloud Integration against
a test tenant on Cloud Foundry. Nearly all of them worked, the search by a custom header among them. The
three requests above failed. The Log Files API answered as well, with lines in another format than on Neo
([ADR 0013](0013-tool-visibility-and-payload-access.md)). A second run on the same day, with the corrections,
had no error: `Runs` answers without an option, and SAP gives custom headers for one message at a time.

No other service has run against a tenant. Still open:

- whether API Management accepts a batch without a CSRF token inside the part;
- whether Integration Assessment asks for a CSRF token at all;
- whether the credentials of one service key serve both the local and the cloud access of an edge
  runtime;
- whether SAP keeps the fields that an update of an integration package, an API provider, a common resource
  (Open Connectors) or a binary parameter doesn't send. The definitions don't say it. The server sends what the
  caller names, and a plan of such a change says that this is open;
- whether SAP returns `defaultValue` and `required` in the configuration of a formula. The definition has them for an
  update and not for what a read returns. New steps or triggers go to SAP together with the configuration that the
  server has read, so what SAP leaves out there is lost;
- whether API Management takes `Basic`, `OAuth2` and `ClientCertificate` for `authType` of an API provider. The
  definition lists `NONE` and `BASIC` only.
