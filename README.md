# SAP Integration Suite MCP Server

[![npm version](https://img.shields.io/npm/v/sap-integration-suite-mcp-server.svg?style=flat-square&color=brightgreen)](https://www.npmjs.com/package/sap-integration-suite-mcp-server)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-blue.svg?style=flat-square)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24-green.svg?style=flat-square)](https://nodejs.org/)
[![Docker](https://img.shields.io/badge/Docker-Node%2024--alpine-blue.svg?style=flat-square)](Dockerfile)
[![MCP](https://img.shields.io/badge/MCP-2026--07--28-orange.svg?style=flat-square)](https://modelcontextprotocol.io/)
[![CI](https://github.com/ridvanpolat/sap-integration-suite-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/ridvanpolat/sap-integration-suite-mcp-server/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-yellow.svg?style=flat-square)](LICENSE)

A **Model Context Protocol (MCP)** server for the **SAP Integration Suite**. It gives AI clients (Claude Desktop, Cursor, VS Code, Zed, or any MCP client) 56 tools, 21 resources and 17 prompts across six SAP services — Cloud Integration, API Management, Event Mesh, Integration Assessment, Open Connectors and Edge Integration Cell — over **STDIO** and **Streamable HTTP**. It is built on the official MCP TypeScript SDK 2 (`@modelcontextprotocol/server`).

What the server does to make that safe to run is described in [Security & Compliance](#security--compliance) and the [architecture decision records](docs/adr/README.md); how to operate it is in the [operations runbook](docs/operations.md).

---

## Table of Contents

- [Architectural Overview](#architectural-overview)
- [Supported SAP Domains](#supported-sap-domains)
- [Multi-Transport Architecture (STDIO, Streamable HTTP)](#multi-transport-architecture-stdio-streamable-http)
- [Resilience & Security Core](#resilience--security-core)
- [Environment Configuration & Strict Namespacing](#environment-configuration--strict-namespacing)
  - [Domain Activation Mechanism](#domain-activation-mechanism)
  - [Environment Variables Reference](#environment-variables-reference)
- [Semantic Tools, Resources & Prompts Matrix](#semantic-tools-resources--prompts-matrix)
  - [1. Cloud Integration (CPI)](#1-cloud-integration-cpi)
  - [2. API Management (APIM)](#2-api-management-apim)
  - [3. Event Mesh](#3-event-mesh)
  - [4. Integration Assessment (IA)](#4-integration-assessment-ia)
  - [5. Open Connectors (OC)](#5-open-connectors-oc)
  - [6. Edge Integration Cell (EIC)](#6-edge-integration-cell-eic)
- [Getting Started & Build Commands](#getting-started--build-commands)
  - [Prerequisites](#prerequisites)
  - [Installation](#installation)
  - [Available Scripts](#available-scripts)
  - [Local Development & Typecheck](#local-development--typecheck)
  - [Running the Test Suite](#running-the-test-suite)
  - [Building for Production](#building-for-production)
  - [SAP API definitions](#sap-api-definitions)
- [Docker & Containerization](#docker--containerization)
- [MCP Client Configuration Guide](#mcp-client-configuration-guide)
  - [Claude Desktop](#claude-desktop)
  - [Cursor IDE](#cursor-ide)
  - [VS Code (Cline / Roo Code / Claude Dev)](#vs-code-cline--roo-code--claude-dev)
  - [Zed Editor](#zed-editor)
  - [Remote / Network Clients (Streamable HTTP)](#remote--network-clients-streamable-http)
- [Security & Compliance](#security--compliance)
- [Further Documentation](#further-documentation)
- [License](#license)

---

## Architectural Overview

Connecting large language models directly to heterogeneous enterprise systems presents significant challenges: complex OData payloads, multiple authentication protocols, stateful CSRF token handshakes, context window limits, and transport pollution.

The **SAP Integration Suite MCP Server** decouples core business logic from transport bindings, acting as a modular, unified protocol gateway:

```
┌────────────────────────────────────────────────────────────────────────┐
│                   AI Clients (Claude, Cursor, Zed, VS Code)            │
└───────────────────────────────────▲────────────────────────────────────┘
                                    │
                     ┌──────────────┴──────────────┐
                     │ STDIO (JSON-RPC)            │ Streamable HTTP
                     ▼                             ▼
              ┌──────────────┐          ┌─────────────────────┐
              │ src/index    │          │ src/streamable-http │
              └──────┬───────┘          └──────────┬──────────┘
                     │                             │
                     └──────────────┬──────────────┘
                                    │
                                    ▼
┌────────────────────────────────────────────────────────────────────────┐
│            Decoupled MCP Core Logic & Dynamic Registry (`src/app.ts`)  │
│                                                                        │
│   ┌────────────────────────────────────────────────────────────────┐   │
│   │ Dynamic Registry & Selective Domain Loader                     │   │
│   └──────┬────────────┬─────────────┬─────────────┬───────────┬────┘   │
│          │            │             │             │           │        │
│          ▼            ▼             ▼             ▼           ▼        │
│      ┌──────┐     ┌──────┐      ┌───────┐     ┌───────┐   ┌───────┐    │
│      │ CPI  │     │ APIM │      │  EM   │     │  IA   │   │  OC   │... │
│      └──────┘     └──────┘      └───────┘     └───────┘   └───────┘    │
│                                                                        │
│   ┌────────────────────────────────────────────────────────────────┐   │
│   │ Core (tool pipeline + SAP client, src/core)                    │   │
│   │  • Access classification, read-only profile, scope checks      │   │
│   │  • OAuth2 token cache, CSRF handshake, cookie jar              │   │
│   │  • Deadlines, retries, circuit breaker, bulkhead, byte limits  │   │
│   │  • OData builders (escaped keys and filters), URL origin guard │   │
│   │  • Output redaction, stable error codes                        │   │
│   │  • JSON logs on stderr, audit records, metrics, tracing        │   │
│   └────────────────────────────────────────────────────────────────┘   │
└───────────────────────────────────▲────────────────────────────────────┘
                                    │ HTTPS / REST / OData
┌───────────────────────────────────▼────────────────────────────────────┐
│                       SAP BTP Integration Suite                         │
│  [Cloud Integration]  [API Management]  [Event Mesh]                   │
│  [Integration Assessment]  [Open Connectors]  [Edge Integration Cell]  │
└────────────────────────────────────────────────────────────────────────┘
```

---

## Multi-Transport Architecture (STDIO, Streamable HTTP)

The server supports two transport modes, allowing flexible deployment across local developer desktops, network gateways, container runtimes, and remote AI workflows:

### 1. Standard Input/Output (`STDIO`) — `src/index.ts`
- **For local AI clients** that start the server as a child process (Claude Desktop, Cursor, VS Code, Zed).
- **Protocol**: JSON-RPC 2.0 frames over `stdin`/`stdout`, for clients of MCP 2026-07-28 and of the earlier revisions; the client's first message decides. stdout carries nothing else; logs are JSON lines on stderr.
- **Credentials**: SAP credentials come from the environment, as the MCP authorization specification recommends for STDIO. The process exits when the client closes stdin.

### 2. Streamable HTTP — `src/streamable-http.ts`
- **The current MCP HTTP transport**, for two generations of clients on one endpoint ([ADR 0012](docs/adr/0012-major-dependency-upgrades.md)):
  - **MCP 2026-07-28**: every `POST /mcp` is self-contained. There is no `initialize` and no session; the `Mcp-Method` and `Mcp-Name` headers name the method and the tool, and the server refuses a request whose headers and body disagree. Any replica can answer any request.
  - **MCP 2025-11-25 and earlier**: clients that open with `initialize` get a session, as before. `MCP_LEGACY_PROTOCOL=reject` turns these revisions off.
- **Endpoints**: `POST /mcp` (requests; `initialize` for the earlier revisions), `GET /mcp` (notification stream of a session), `DELETE /mcp` (end session), `GET /livez`, `GET /readyz`, `GET /health`, and — with authentication — `GET /.well-known/oauth-protected-resource[/mcp]` (RFC 9728).
- **Port and bind**: `PORT` or `MCP_PORT` (default `3001`), `HOST` (default `127.0.0.1`; the container image sets `0.0.0.0`).
- **Several replicas**: requests of MCP 2026-07-28 need no session affinity. For clients of the earlier revisions set `MCP_STATELESS=true`: every request is then served without a session, and `GET` and `DELETE /mcp` answer 405 ([ADR 0004](docs/adr/0004-scale-out-and-session-model.md)).

The older HTTP+SSE transport was removed in 2.0.0 (see [ADR 0010](docs/adr/0010-generated-code-and-sse.md)); clients connect to `/mcp` instead of `/sse`.

### The HTTP transport refuses to start without authentication

The HTTP transport validates OAuth 2.0 bearer tokens (JWT, signature checked against the issuer's JWKS, plus issuer, audience and expiry) and enforces scopes per tool call. A token issued for another API is refused, and `MCP_AUTH_ALLOWED_CLIENTS` restricts which client applications may call at all. Configure `MCP_AUTH_ISSUER` and `MCP_AUTH_AUDIENCE`, or set `MCP_ALLOW_UNAUTHENTICATED=true` to run without authentication (a warning is logged at every start). CORS is off unless `MCP_CORS_ORIGINS` lists origins, a request with any other `Origin` receives 403, and the `Host` header is validated (`MCP_ALLOWED_HOSTS`). Sessions are bound to the token subject, limited per client and evicted when idle. See [ADR 0002](docs/adr/0002-inbound-authentication-http.md). For Microsoft Entra ID, Azure API Management and the MCP Gateway of SAP Integration Suite, see [Identity providers and gateways](docs/gateways.md).

---

## Supported SAP Domains

The server covers six components of SAP Integration Suite. A component is active once its URL is configured. This is what the tools do; with `MCP_TOOL_PROFILE=read-only` they only read:

1. **Cloud Integration (CPI)**: Reads integration packages and their artifacts, deployed artifacts, message processing logs, data stores, variables, keystore entries, credentials (never their secrets) and the B2B Partner Directory. Creates, updates and deletes packages, deploys and undeploys integration flows, and deletes data store entries. Diagnostic tools summarize failures, judge the health of an integration flow, find messages by business key and report expiring certificates. It doesn't edit integration flows, security material or the Partner Directory.
2. **API Management (APIM)**: Reads API proxies with their endpoints and policies, products, providers, applications, developers, key-value maps, certificate stores, virtual hosts and traffic analytics. Creates and deletes proxies, products, providers and key-value map entries, updates providers, and publishes products.
3. **Event Mesh**: Creates, updates, purges and deletes queues, manages their topic subscriptions and the webhook subscriptions, publishes messages and CloudEvents, and consumes and acknowledges messages.
4. **Integration Assessment (IA)**: Reads the catalog of the Integration Solution Advisory Methodology (ISA-M): applications, technologies, domains, styles, patterns and requests. Maintains applications, technologies, characteristics and requests, and exports and imports the content.
5. **Open Connectors (OC)**: Reads the connector catalog, hubs, jobs and usage analytics. Manages connector instances, virtual data resources with their transformations, and workflow formulas.
6. **Edge Integration Cell (EIC)**: Reads the components, pods, events and metrics of an edge runtime, its message processing logs, message store, data stores, queues and Partner Directory. Restarts components, manages jobs, and moves, retries and deletes queued messages.

---

## Resilience & Security Core

- **Tool guardrails**: every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`). `MCP_TOOL_PROFILE=read-only` rejects every write or destructive call before any SAP request. On authenticated HTTP transports each call needs the scope for its level (`sap.read` ⊂ `sap.write` ⊂ `sap.destructive`, names configurable).
- **Reads separated from writes**: a caller is offered only the tools and actions it may use. With a read token or the read-only profile, `delete`, `deploy`, `purge` and the other changing actions are not in the tool list at all, and tools that only change things are not listed. Every call is still checked. `MCP_TOOL_VISIBILITY=all` lists everything. See [ADR 0013](docs/adr/0013-tool-visibility-and-payload-access.md).
- **Only the tools a deployment is for**: `MCP_ALLOWED_TOOLS` names the tools, or single actions of them, that a deployment offers. An agent that watches integration flows then sees four tools instead of 56 ([operations runbook](docs/operations.md#offering-only-some-tools)).
- **Changes with a person's approval**: `sap_plan_change` shows what a change would do and changes nothing. With `MCP_APPROVAL=confirm` the client asks its user before every change; with `grant` a change needs an approval that your approval service signed for exactly this change in this state. It works once, and the records name who gave it ([operations runbook](docs/operations.md#changes-with-approval), [ADR 0021](docs/adr/0021-changes-with-approval.md)).
- **Payloads off by default**: calls that return message bodies, attachments or stored entries are refused with `[PAYLOAD_ACCESS_DISABLED]` unless `MCP_ALLOW_PAYLOAD_ACCESS=true`. Metadata, headers and error texts stay available.
- **Scripts off by default**: the files of integration artifacts are shown only with `MCP_ALLOW_CONTENT_READS=true`. Secrets that somebody wrote into a script are masked in the usual forms ([operations runbook](docs/operations.md#reading-the-content-of-artifacts), [ADR 0022](docs/adr/0022-reading-the-content-of-artifacts.md)). Changing them takes three settings, works in named packages of a development tenant only, and a deployment that could write a script and deploy it without a person doesn't start ([operations runbook](docs/operations.md#changing-the-content-of-artifacts), [ADR 0023](docs/adr/0023-changing-the-content-of-artifacts.md)).
- **Safe URLs**: key predicates and `$filter` literals are built with escaping (`O'Brien` → `'O''Brien'`), caller-supplied predicates are parsed and re-serialized, path segments are encoded and `.`/`..` rejected, absolute URLs are only followed to the configured origin, and SAP and token URLs must use HTTPS (loopback hosts excepted for development).
- **Published requests only**: a test compares every request of every tool with SAP's API definitions, and the server refuses a request to anything SAP doesn't publish with `[NOT_AVAILABLE]` instead of sending it ([ADR 0015](docs/adr/0015-published-requests-only.md)).
- **OAuth2 and CSRF**: OAuth2 tokens are cached per domain and CSRF tokens per SAP service, refreshed single-flight, invalidated only when they fail, and never cached after a failed refresh. A 401 triggers one token refresh; a 403 on a mutation triggers one CSRF refresh.
- **Upstream resilience**: one deadline per attempt covers headers and body (`SAP_TIMEOUT_MS`); MCP cancellation aborts the SAP request; GET/HEAD are retried with exponential backoff, full jitter and `Retry-After`; a circuit breaker and a concurrency bulkhead protect each domain; requests to each SAP service are limited to `SAP_RATE_LIMIT_PER_MINUTE` (default 600), and a 429 from SAP pauses all requests to that service until its `Retry-After` has passed; bodies are capped while streaming (`SAP_MAX_RESPONSE_BYTES`). See [ADR 0005](docs/adr/0005-upstream-resilience.md).
- **Context window protection**: collections are truncated to `SAP_MAX_RESULTS` (default 50) with a pagination note. A result above `MCP_MAX_RESULT_BYTES` (default 1 MiB) is cut between two entries, so its JSON stays valid.
- **Output redaction**: credential-like fields (passwords, secrets, API keys, tokens) and Key-Value Map values are masked as `[REDACTED]` in tool results; error results keep SAP's message but not query values or raw HTML. `MCP_REDACT_SECRETS=false` opts out. See [ADR 0008](docs/adr/0008-output-redaction.md).
- **Stable error codes**: every error result starts with a code such as `[UPSTREAM_NOT_FOUND]` or `[FORBIDDEN_BY_PROFILE]` ([ADR 0007](docs/adr/0007-error-model.md)).
- **Structured results**: the diagnostic tools publish an output schema and return their result as `structuredContent` next to the text, and every error says in it whether the same call can be sent again. Text that other people wrote stands only in objects named `untrusted`, and `source` names the deployment that answered. `MCP_STRUCTURED_RESULTS=all` does the same for every tool ([operations runbook](docs/operations.md#results-for-programs), [ADR 0016](docs/adr/0016-structured-results.md)).
- **Observability**: structured JSON logs on stderr with redaction, audit records for every write, destructive and refused call, one log record per SAP request that names the caller and the tool call, optional Prometheus metrics (`MCP_METRICS_PORT`) and OpenTelemetry tracing. Every SAP request carries `X-Correlation-ID` and a W3C `traceparent`, so a call can be followed from the client to SAP ([ADR 0006](docs/adr/0006-observability.md)).
- **Audit records for a SIEM**: with `MCP_AUDIT_OUTPUT` every tool call and resource read leaves a record of who called, for which person, what, on which object and with which outcome, in a [published format](schemas/agent-audit/v1.json). A change is recorded before SAP is called and refused if that isn't possible. Arguments that name no object appear only as a hash ([operations runbook](docs/operations.md#audit-records-of-agent-calls), [ADR 0017](docs/adr/0017-agent-audit-records.md)).


---

## Environment Configuration & Strict Namespacing

### Domain Activation Mechanism

To keep memory usage minimal and prevent prompt bloat in LLM contexts, the server uses a **Dynamic Registry Pattern**:

- **A domain is only registered if its specific `_URL` environment variable is defined.**
- If you only need Cloud Integration and API Management, you only supply `SAP_CPI_URL` and `SAP_APIM_URL`. The other four domains remain dormant, and their tools will not be exposed to the LLM.
- If no domain URLs are provided, the server starts in idle mode and logs a warning on stderr.

### Environment Variables Reference

Copy `.env.example` to `.env` in the root of the project to get started:

```bash
cp .env.example .env
```

Then check the settings, the service keys and their [roles at SAP](docs/operations.md#roles-at-sap). The report names what is missing, and the exit code is 1 when something can't work ([how to read it](docs/operations.md#checking-a-deployment)):

```bash
npx -y sap-integration-suite-mcp-server --check
```

| Environment Variable | Description | Example / Format |
|---|---|---|
| **Cloud Integration (CPI)** | | |
| `SAP_CPI_URL` | Cloud Integration base API URL | `https://<tenant>.it-cpi018.cfapps.<region>.hana.ondemand.com/api/v1` |
| `SAP_CPI_TOKEN_URL` | OAuth2 Token Endpoint | `https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token` |
| `SAP_CPI_CLIENT_ID` | OAuth2 Client ID | `sb-clone-cpi!b1234...` |
| `SAP_CPI_CLIENT_SECRET` | OAuth2 Client Secret | `secret...` |
| **API Management (APIM)** | | |
| `SAP_APIM_URL` | API Management: `url` of the service key (plan `apiportal-apiaccess`) | `https://<region>apiportal.cfapps.<region>.hana.ondemand.com` |
| `SAP_APIM_TOKEN_URL` | OAuth2 Token Endpoint | `https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token` |
| `SAP_APIM_CLIENT_ID` | OAuth2 Client ID | `sb-clone-apim!b1234...` |
| `SAP_APIM_CLIENT_SECRET`| OAuth2 Client Secret | `secret...` |
| **Event Mesh** | | |
| `SAP_EM_URL` | Event Mesh Management / REST URL | `https://enterprise-messaging-pubsub.cfapps.<region>.hana.ondemand.com` |
| `SAP_EM_TOKEN_URL` | OAuth2 Token Endpoint | `https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token` |
| `SAP_EM_CLIENT_ID` | OAuth2 Client ID | `sb-clone-em!b1234...` |
| `SAP_EM_CLIENT_SECRET` | OAuth2 Client Secret | `secret...` |
| **Integration Assessment (IA)** | | |
| `SAP_IA_URL` | Integration Assessment base API URL: the host in `entities` of the service key | `https://intas-api.cfapps.<region>.hana.ondemand.com` |
| `SAP_IA_TOKEN_URL` | OAuth2 Token Endpoint | `https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token` |
| `SAP_IA_CLIENT_ID` | OAuth2 Client ID | `sb-clone-ia!b1234...` |
| `SAP_IA_CLIENT_SECRET` | OAuth2 Client Secret | `secret...` |
| **Open Connectors (OC)** | | |
| `SAP_OC_URL` | Open Connectors Elements v2 API URL | `https://api.openconnectors.ext.<region>.hana.ondemand.com/elements/api-v2` |
| `SAP_OC_USER_SECRET` | User Secret (Header: `User <secret>`) | `usr_secret_abc...` |
| `SAP_OC_ORG_SECRET` | Organization Secret (Header: `Organization <secret>`) | `org_secret_xyz...` |
| **Edge Integration Cell (EIC)** | | |
| `SAP_EIC_URL` | Edge Integration Cell: API virtual host of the runtime (local API access). To change the partner directory, SAP's cloud access instead: `https://<API host>/location/<runtime location>` | `https://<api-virtual-host>` |
| `SAP_EIC_TOKEN_URL` | OAuth2 Token Endpoint | `https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token` |
| `SAP_EIC_CLIENT_ID` | OAuth2 Client ID | `sb-clone-eic!b1234...` |
| `SAP_EIC_CLIENT_SECRET`| OAuth2 Client Secret | `secret...` |
| **Credentials from files** | | |
| `SAP_<SERVICE>_CLIENT_CERT_FILE` / `SAP_<SERVICE>_CLIENT_KEY_FILE` | A client certificate in place of the client secret, for every service with a client ID ([runbook](docs/operations.md#credentials-from-files)) | `/etc/sap/tls.crt`, `/etc/sap/tls.key` |
| `SAP_<SERVICE>_CLIENT_ID_FILE` / `SAP_<SERVICE>_CLIENT_SECRET_FILE` | Files in place of the values. A new secret in the file needs no restart | `/etc/sap/client-secret` |
| `SAP_OC_USER_SECRET_FILE` / `SAP_OC_ORG_SECRET_FILE` | The same for Open Connectors | `/etc/sap/user-secret` |
| **Global Settings** | | |
| `MCP_CUSTOMER` / `MCP_TENANT` / `MCP_LANDSCAPE` | Names of this deployment: customer, tenant (Default: the host in `SAP_CPI_URL`) and `dev`, `test` or `prod` | `acme`, `acme-test`, `test` |
| `SAP_MAX_RESULTS` | Maximum records returned per array query (Default: `50`) | `50` |
| `LOG_LEVEL` | Logging verbosity: `debug`, `info`, `warn`, `error` (Default: `info`) | `info` |
| `MCP_ENABLE_EXPORT_TOOL` | Registers the read-only `sap_export_get` tool for automated pipelines (Default: `false`) | `true` |
| `SAP_EXPORT_MAX_BYTES` | Maximum response size returned by `sap_export_get`, in bytes (Default: `15728640` = 15 MB) | `15728640` |
| `MCP_TOOL_PROFILE` | `full` (default) or `read-only` (rejects write and destructive calls) | `read-only` |
| `MCP_REDACT_SECRETS` | Mask credential-like fields in tool output (Default: `true`) | `true` |
| `MCP_ALLOW_PAYLOAD_ACCESS` | Allow calls that return message bodies, attachments and stored entries (Default: `false`) | `false` |
| `MCP_ALLOW_CONTENT_READS` | Offer `sap_cpi_read_artifact_content`, which shows scripts, mappings and schemas of integration artifacts (Default: `false`) | `false` |
| `MCP_ALLOW_CONTENT_WRITES` | Offer `sap_cpi_change_artifact_content`, which writes them (Default: `false`). Needs `MCP_WRITE_PACKAGES` and `MCP_LANDSCAPE=dev` or `test` ([runbook](docs/operations.md#changing-the-content-of-artifacts)) | `false` |
| `MCP_WRITE_PACKAGES` | IDs of the packages whose artifacts may be changed, separated by commas | `acme.orders,acme.invoices` |
| `MCP_TOOL_VISIBILITY` | `permitted` (default) lists only the tools and actions the caller may use; `all` lists everything | `permitted` |
| `MCP_ALLOWED_TOOLS` | The only tools this deployment offers, as `<tool>` or `<tool>:<action>`, separated by commas (Default: all). An unknown name stops the start | `sap_cpi_get_process_health,sap_cpi_manage_runtime_artifact:list` |
| `MCP_STRUCTURED_RESULTS` | Results that also have a structured form: `declared` (Default: the tools with an output schema, and every error), `all` or `off` | `all` |
| `MCP_AUDIT_OUTPUT` | Where audit records of agent calls go: `stderr` or the absolute path of a file (Default: off). Needs `MCP_CUSTOMER` and a tenant | `stderr` |
| `MCP_APPROVAL` | What a change needs besides its scope: `off` (Default), `confirm` (the client asks its user) or `grant` (a signed approval). See [Changes with approval](docs/operations.md#changes-with-approval) | `confirm` |
| `MCP_STATE_KEY` or `MCP_STATE_KEY_FILE` | For `confirm` over HTTP: at least 32 bytes, the same on every replica | output of `openssl rand -base64 48` |
| `MCP_APPROVAL_ISSUER` / `MCP_APPROVAL_JWKS_URI` | For `grant`: who signs the approvals, and where the public keys are if the issuer publishes no metadata | `https://approvals.example.com` |
| `SAP_RATE_LIMIT_PER_MINUTE` / `SAP_RATE_LIMIT_BURST` | Requests per minute to each SAP service (Default: `600`, `0` disables) and the burst before the rate applies (Default: `50`) | `300`, `20` |
| `SAP_EM_WEBHOOK_ALLOWED_HOSTS` | Optional allowlist for Event Mesh webhook endpoints (`*.example.com` allowed); HTTPS only when set | `hooks.example.com` |
| **HTTP transport** | | |
| `MCP_AUTH_ISSUER` / `MCP_AUTH_AUDIENCE` | OIDC issuer and accepted token audience(s); required unless `MCP_ALLOW_UNAUTHENTICATED=true` | `https://idp.example.com`, `https://mcp.example.com/mcp` |
| `MCP_AUTH_SCOPE_CLAIMS` / `MCP_AUTH_SCOPE_PREFIX` | Token claims that carry scopes (Default: `scope,scp`); prefix of the scope names as clients request them | `scp,roles`, `api://<application id>/` |
| `MCP_AUTH_SUBJECT_CLAIM` / `MCP_AUTH_ALLOWED_CLIENTS` | Claim that names the caller in logs (Default: `sub`); client applications whose tokens are accepted (Default: every client of the issuer) | `oid`, `<client application id>` |
| `MCP_ALLOW_UNAUTHENTICATED` | Explicit opt-out from inbound authentication (Default: `false`) | `false` |
| `HOST` / `PORT` | Bind address (Default: `127.0.0.1`) and port (Default: `3001`; the container image uses `3000`) | `0.0.0.0`, `3000` |
| `MCP_CORS_ORIGINS` / `MCP_ALLOWED_HOSTS` | Browser origins allowed by CORS; accepted `Host` names | `https://console.example.com` |
| `MCP_STATELESS` | Serve clients of the MCP revisions before 2026-07-28 without a session too, so any replica can answer them (Default: `false`) | `true` |
| `MCP_LEGACY_PROTOCOL` | `serve` (Default) or `reject` clients of the MCP revisions before 2026-07-28, on HTTP and STDIO | `reject` |

Resilience, limit and observability settings (`SAP_TIMEOUT_MS`, `SAP_RETRY_*`, `SAP_CIRCUIT_*`, `SAP_MAX_CONCURRENCY`, `MCP_MAX_RESULT_BYTES`, `MCP_METRICS_PORT`, session limits and more) are listed with their defaults in [`.env.example`](.env.example) and the [operations runbook](docs/operations.md).


---

## Read-Only Export Tool for Automated Pipelines (`sap_export_get`)

The semantic tools are tuned for LLM context windows: they truncate arrays to `SAP_MAX_RESULTS` and decode every non-JSON body as text. Automated consumers need complete, unmodified data instead (full OData pages, iFlow ZIPs via `$value`), so the server can expose one additional tool. It is **opt-in**: it is registered only when `MCP_ENABLE_EXPORT_TOOL=true`, so interactive clients keep the curated semantic tool set by default.

| Argument | Description |
|---|---|
| `domain` | One of `cloud-integration`, `api-management`, `event-mesh`, `integration-assessment`, `open-connectors`, `edge-integration-cell`. Must be configured on the server. |
| `path` | Path relative to the domain base URL, e.g. `/api/v1/IntegrationDesigntimeArtifacts(Id='Flow_1',Version='active')/$value`. Mutually exclusive with `nextLink`. |
| `nextLink` | Absolute pagination link from a previous result. It must share the domain's origin and base path. |
| `query` | Query parameters (`$filter`, `$top`, `$expand`, `$select`, …). Not allowed together with `nextLink`. |
| `format` | `json` (default) returns `{ status, data, nextLink }` as text with the untruncated body; `binary` returns a base64 MCP `resource` blob plus `{ status, contentType, sizeBytes, sha256 }` metadata. |
| `maxBytes` | Optional per-call size limit, capped by `SAP_EXPORT_MAX_BYTES`. |

Guarantees:

- **GET only.** No CSRF handshakes and no mutating verbs.
- **Confined paths.**
  - A path must start with `/`.
  - It must not contain a host or scheme, traversal segments (`.`, `..`, or percent-encoded variants), `?`, `#`, `\`, whitespace or control characters.
  - Query parameters go through `query`.
  - It must lie in a service that SAP publishes for the domain; anything else answers `[NOT_AVAILABLE]` and is not sent.
- **Size caps.** JSON and binary bodies are streamed and rejected once they exceed the limit (`[PAYLOAD_TOO_LARGE]`), before anything is buffered.
- **Redaction.** JSON output follows the same redaction policy as the other tools; binary archives are returned unchanged.
- **Payloads need the switch.** `$value` of message store entries, attachments, traced messages, B2B documents, data store entries, variables, JMS messages and log files is refused with `[PAYLOAD_ACCESS_DISABLED]` unless `MCP_ALLOW_PAYLOAD_ACCESS=true`. Design-time archives are not affected.
- **Traceable.** Requests carry the correlation and trace ids of the tool call and are logged with the caller.
- **Stable error codes.** `[DOMAIN_NOT_CONFIGURED]`, `[INVALID_REQUEST]`, `[PAYLOAD_TOO_LARGE]` and the other codes of the [error model](docs/adr/0007-error-model.md) prefix error texts so pipelines can branch on them.

> SAP's API Policy forbids systematic and large-scale extraction. When a use of this tool would count as that is described in [SAP's API Policy and this server](docs/sap-api-policy.md#4-reading-in-bulk-and-the-export-tool).
>
> Clients that share a server with interactive LLM agents should hide `sap_export_get` from the agent's tool list, because raw pages and base64 archives are not suitable for chat context.

---

## Semantic Tools, Resources & Prompts Matrix

Instead of creating hundreds of brittle 1:1 endpoint mappings, the server provides **consolidated semantic tools** powered by strict Zod validation schemas, along with direct URI resources and guided prompt workflows.

### 1. Cloud Integration (CPI)

#### Tools
- `sap_cpi_query_entities`: Generic OData v2 query engine supporting collections: `IntegrationPackages`, `IntegrationDesigntimeArtifacts`, `IntegrationRuntimeArtifacts`, `MessageProcessingLogs`, `DataStores`, `DataStoreEntries`, `Variables`, `KeystoreEntries`, `UserCredentials`, `CertificateUserMappings`, `Partners`, `AuthorizedUsers`, `AlternativePartners`. Supports `$filter`, `$select`, `$orderby`, `$expand`, `$top`, and `$skip`; SAP offers only paging for data stores, their entries and variables, and lists `IntegrationDesigntimeArtifacts` per package (`sap_cpi_manage_package`).
- `sap_cpi_get_entity`: Retrieve a single CPI entity by ID, or by key predicate where SAP uses several keys.
- `sap_cpi_manage_package`: Inspect, create, update, or delete Integration Packages.
- `sap_cpi_manage_designtime_artifact`: Manage iFlows, value mappings, and script collections (get details, list configurations, deploy artifact, see how a deployment went). A deployment says which version and which content it has deployed.
- `sap_cpi_check_artifact`: Runs SAP's checks of a saved artifact, which change nothing in it: whether SAP can build an integration flow, and which of SAP's design guidelines an integration flow or a script collection doesn't meet ([ADR 0024](docs/adr/0024-checking-and-handing-over.md)).
- `sap_cpi_manage_runtime_artifact`: Query worker node deployment status, inspect runtime errors, or undeploy artifacts.
- `sap_cpi_get_message_processing_logs`: List message processing logs (MPL) by status, integration flow and time window, or read one message: summary, error with its text, run steps, attachments and custom header properties.
- `sap_cpi_manage_data_store`: Query data stores, inspect and delete entries, and manage variables.
- `sap_cpi_manage_security_material`: Inspect keystore entries, view certificate expiration dates, and list deployed credentials.
- `sap_cpi_manage_partner_directory`: Read B2B Partners, string and binary Parameters, Authorized Users, and Alternative Partners.
- `sap_cpi_read_artifact_content`: The files of a saved integration flow, script collection, message mapping or value mapping: a list with sizes and hashes, the text of a script, mapping or schema, and the files that differ between two versions. Secrets in them are masked in the usual forms, and the model of a flow isn't shown. Needs `MCP_ALLOW_CONTENT_READS=true` ([ADR 0022](docs/adr/0022-reading-the-content-of-artifacts.md)).
- `sap_cpi_change_artifact_content`: Changes the saved content of an integration flow or a script collection, one change per call: creates an empty artifact, adds, replaces or deletes a script, mapping or schema, sets an externalized parameter, or saves a version. Refuses a change if the content isn't what the caller has read. Needs `MCP_ALLOW_CONTENT_WRITES=true` and two more settings ([ADR 0023](docs/adr/0023-changing-the-content-of-artifacts.md)).
- `sap_cpi_manage_messaging_queues`: JMS broker capacity, queues with their depth, and the messages in a queue with status, retries and processing log. Moves, retries and deletes messages; a move or a retry has to say which messages it means ([ADR 0018](docs/adr/0018-moving-and-retrying-jms-messages.md)).

Diagnostic tools answer an operations question in one call with a short, structured result. They only read, and they never return message bodies:

- `sap_cpi_find_messages_by_business_key`: Find messages by application message ID, correlation ID, message GUID, or the value of a custom header property such as an order number. With `includeRelated` it follows a document into the other flows that processed it, with status and error.
- `sap_cpi_summarize_failures`: Messages of a time window that failed, were escalated or are being retried, grouped by integration flow, with counts, failure rate, first and last failure and the distinct errors, each with a fingerprint.
- `sap_cpi_get_process_health`: Deployment status, message counts by status, failure rate, latest error, how many messages completed since, how many had an error after the last success, the oldest message in process, and a verdict (`healthy`, `degraded`, `failing`, `no_messages`, `not_deployed`) for one integration flow.
- `sap_cpi_check_expiring_security_material`: Keystore entries and certificate-to-user mappings that have expired or expire within a number of days.
- `sap_cpi_get_inbound_access_log`: The HTTP access log of the runtime node: inbound calls with client, user, path and status, for example every call that was refused. SAP documents this API for Neo; on Cloud Foundry it has not been tested, and a tenant without it gets an answer that says what to check instead.
- `sap_cpi_list_recent_changes`: What was last changed in a time window, newest first: deployed artifacts, keystore entries, user credentials and OAuth2 client credentials. Names and times only; who made a change appears on request.
- `sap_cpi_describe_integration_flow`: What one integration flow is made of: package, versions, whether a message or a timer starts it, endpoints, channels with adapter, address and credential alias, how its exception subprocesses end, externalized parameters with secrets masked, names of custom headers, how many recent messages have an application message ID, messages per day, and a [hash of its content](docs/content-hash.md).

SAP's log doesn't hold every message on every tenant. The field `basis` says what a result rests on, and why there is no failure rate when the log can't carry one ([What the message diagnostics rest on](docs/operations.md#what-the-message-diagnostics-rest-on)).

#### Resources
- `sap://cpi/packages`: Summary catalog of all Integration Packages.
- `sap://cpi/runtime-artifacts`: Currently deployed integration artifacts and status.
- `sap://cpi/failed-messages`: Recent failed message processing logs.

#### Prompts
- `cpi-troubleshoot-failed-messages`: Diagnosis of one message or of the recent failures, from the summary down to the single error.
- `cpi-audit-security-artifacts`: Audit keystore certificates, credentials, and user mappings.
- `cpi-inspect-package`: Inspect package contents and cross-reference active runtime deployments.

---

### 2. API Management (APIM)

#### Tools
- `sap_apim_query_entities`: Query collections: `APIProxies`, `APIProducts`, `APIProviders`, `Applications`, `Developers`, `KeyMapEntries`, `CertificateStores`, `VirtualHosts`. SAP offers no request for `Subscriptions` and `RatePlans`; they answer `[NOT_AVAILABLE]`.
- `sap_apim_manage_proxy`: Inspect API Proxies with their endpoints and policies, create, or delete them.
- `sap_apim_manage_product`: Manage API Products, bundle proxies, set rate limits and quotas, publish, or delete.
- `sap_apim_manage_provider`: Manage backend API Provider connectivity destinations, hosts, ports, and SSL settings.
- `sap_apim_manage_key_value_map`: Inspect and manage Key-Value Maps (KVM) for configurations and environment parameters.
- `sap_apim_manage_application`: Inspect developer apps, their API Products and their API key.
- `sap_apim_get_analytics`: Retrieve API traffic volumes, response latency, and HTTP error rate metrics.
- `sap_apim_manage_certificate_store`: Inspect Keystores and Truststores. SAP offers no request for the certificates in them.

#### Resources
- `sap://apim/proxies`: List of registered API Proxies.
- `sap://apim/products`: List of API Products and publication statuses.
- `sap://apim/providers`: Backend API Provider destinations.

#### Prompts
- `apim-troubleshoot-proxy`: Troubleshoot proxy latency bottlenecks and policy execution errors.
- `apim-audit-api-products`: Audit publication states, quotas, and assigned proxies.
- `apim-inspect-provider`: Validate backend destination connectivity and SSL security.

---

### 3. Event Mesh

#### Tools
- `sap_em_manage_queue`: List queues, inspect queue capacity/unacknowledged message counts, create, update, purge, or delete queues.
- `sap_em_manage_queue_subscription`: Manage topic subscriptions for queues (subscribe, unsubscribe, list).
- `sap_em_publish_message`: Publish synchronous messages or CloudEvents to topics or queues.
- `sap_em_consume_message`: Consume a message from a queue; it stays in the queue unless `autoAcknowledge` is true. Returns the message body, so it needs `MCP_ALLOW_PAYLOAD_ACCESS=true`.
- `sap_em_acknowledge_message`: Acknowledge a consumed message by the `messageId` that `sap_em_consume_message` returned, which removes it from the queue.
- `sap_em_manage_webhook_subscription`: Manage webhook push subscriptions, check handshake status, pause, or resume.

#### Resources
- `sap://em/queues`: Overview of queues, capacity, and message backlog.
- `sap://em/subscriptions`: Active webhook push subscriptions and handshake statuses.

#### Prompts
- `em-troubleshoot-queue`: Investigate queue message spikes, backlog, and dead-letter queues.
- `em-audit-webhook-subscriptions`: Audit webhook subscription delivery health and handshake verification.


---

### 4. Integration Assessment (IA)

#### Tools
- `sap_ia_query_entities`: Query ISA-M architecture entities: `Application`, `ApplicationInstance`, `Vendor`, `Technology`, `TechnologyDomain`, `TechnologyInstance`, `TechnologyKeyCharacteristic`, `TechnologyStyle`, `Domain`, `Style`, `IntegrationPattern`, `DeploymentModel`, `DomainDetermination`, `UseCasePattern`, `KeyCharacteristicRecommendationDegree`, `KeyCharacteristicGroup`, `KeyCharacteristic`, `KeyCharacteristicValue`, `MessageFlow`, `IntegrationFlow`, `IntegrationFlowMessageFlow`, `Request`, `RequestLineItem`, `RequestLineItemTechnologyInstanceDecision`.
- `sap_ia_get_entity`: Retrieve specific architecture entity by ID.
- `sap_ia_manage_application`: Manage applications, instances, and vendors.
- `sap_ia_manage_technology`: Manage integration technologies, instances, and architectural links.
- `sap_ia_manage_request`: Manage architecture assessment requests, line items, and create interface requests.
- `sap_ia_manage_characteristic`: Manage evaluation criteria, characteristic groups, and values.
- `sap_ia_manage_content`: Export complete tenant content or import content packages.

#### Resources
- `sap://ia/applications`: Architecture catalog of business applications.
- `sap://ia/technologies`: Catalog of registered integration technologies and instances.
- `sap://ia/requests`: Active integration assessment requests.
- `sap://ia/patterns`: Supported ISA-M integration patterns.

#### Prompts
- `ia-assess-interface-request`: Guided evaluation of interface requirements against ISA-M policies.
- `ia-audit-technologies`: Audit registered technologies and recommendation scoring.
- `ia-review-landscape-message-flows`: Verify landscape message flows against governance principles.

---

### 5. Open Connectors (OC)

#### Tools
- `sap_oc_manage_connector`: Discover connectors in the catalog, inspect configuration parameters, authentication types, supported objects, and OpenAPI docs.
- `sap_oc_manage_instance`: Manage connector instances (create, update, delete, disable, and perform live ping validation).
- `sap_oc_manage_vdr`: Manage Virtual Data Resources (VDR / Common Resources) and vendor transformations.
- `sap_oc_manage_formula`: Manage workflow formulas, triggers, instances, and execution logs.
- `sap_oc_manage_hub`: Explore functional connector hubs (CRM, Finance, Helpdesk, Documents).
- `sap_oc_manage_job`: Inspect scheduled background jobs and detect suspended event polling.
- `sap_oc_get_usage_analytics`: Query usage records, execution latency, error counts, and security audit logs.

#### Resources
- `sap://oc/elements`: Available connectors catalog.
- `sap://oc/instances`: Configured connector instances and health.
- `sap://oc/vdrs`: Canonical Virtual Data Resources.
- `sap://oc/hubs`: Functional category hubs.

#### Prompts
- `oc-inspect-connector`: Guided exploration of connector parameters and supported objects.
- `oc-troubleshoot-instance`: Diagnose instance health and suspended polling jobs.
- `oc-design-vdr`: Step-by-step guidance for designing canonical models and field transformations.

---

### 6. Edge Integration Cell (EIC)

#### Tools
- `sap_eic_query_entities`: Query collections: `Components`, `Jobs`, `MessageProcessingLogs`, `MessagingQueues`, `DataStores`, `DataStoreEntries`, `Variables`, `AlternativePartners`, `AuthorizedUsers`, `BinaryParameters`, `StringParameters`, `Partners`.
- `sap_eic_manage_component`: Inspect microservice components, pods, events, metrics, runtime parameters, and trigger restarts.
- `sap_eic_manage_job`: Inspect, create, update, or delete background and diagnostic jobs and schedules.
- `sap_eic_get_message_processing_logs`: Query local Edge MPLs, error stacks, headers, and attachments.
- `sap_eic_manage_message_store`: Inspect persisted message store entries, payloads (`$value`), and attachments.
- `sap_eic_manage_messaging_queues`: Monitor JMS/Solace broker status, queues, messages, payloads, and execute message move or retry actions.
- `sap_eic_manage_data_stores`: Inspect edge data stores, entries, variables, and download stored payloads.

The payload actions of these three tools (`get_entry_payload`, `get_attachment_payload`, `get_message_payload`, `get_variable_payload`) need `MCP_ALLOW_PAYLOAD_ACCESS=true`.
- `sap_eic_manage_partner_directory`: Read B2B Partner Directory entities and string/binary parameters. SAP offers changes only through its cloud access (`https://<API host>/location/<runtime location>` in `SAP_EIC_URL`).

#### Resources
- `sap://eic/components`: Overview of Edge microservice components and pods.
- `sap://eic/jobs`: Overview of background and maintenance jobs.
- `sap://eic/queues`: Overview of local JMS/Solace messaging queues.
- `sap://eic/failed-messages`: Recent local failed message processing logs.
- `sap://eic/data-stores`: Overview of local edge data stores.

#### Prompts
- `eic-troubleshoot-component`: Diagnose unhealthy pods, restart loops, and container events.
- `eic-troubleshoot-failed-messages`: Root-cause analysis for local edge failures and queue redelivery.
- `eic-audit-edge-node`: Full operational health audit of an edge node.


---

## Getting Started & Build Commands

### Prerequisites

- **Node.js**: 24 or later (CI and the container image use 24; see [ADR 0009](docs/adr/0009-node-lts-policy.md))
- **npm**: 10 or higher

### Installation

Clone the repository and install dependencies:

```bash
git clone https://github.com/ridvanpolat/sap-integration-suite-mcp-server.git
cd sap-integration-suite-mcp-server
npm install
```

Without a clone, run the published package with `npx -y sap-integration-suite-mcp-server` or the [container image](#docker--containerization). The server is listed in the [MCP Registry](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.ridvanpolat/sap-integration-suite-mcp-server) as `io.github.ridvanpolat/sap-integration-suite-mcp-server`.

### Available Scripts

The project includes purpose-built scripts for development, testing, and production across all transports:

| Command | Transport / Target | Description |
|---|---|---|
| `npm run start:stdio` | STDIO (Production) | Runs the compiled server over STDIO (`node dist/index.js`) |
| `npm run start:streamable-http` | Streamable HTTP (Prod) | Runs compiled server over Streamable HTTP (`node dist/streamable-http.js`) |
| `npm run dev:stdio` | STDIO (TypeScript) | Runs STDIO mode with `tsx` (`tsx src/index.ts`) |
| `npm run dev:streamable-http` | Streamable HTTP (TS) | Runs Streamable HTTP mode with `tsx` |
| `npm run run:stdio` | STDIO (Dev Reload) | Live-reloading STDIO runner (`tsx watch`) |
| `npm run run:streamable-http` | Streamable HTTP (Reload)| Live-reloading Streamable HTTP runner (`tsx watch`) |
| `npm run dev` | STDIO (tsx) | Alias of `dev:stdio` |
| `npm test` | Testing | Runs the test suite once (`vitest run`) |
| `npm run test:coverage` | Testing | Runs the tests with the coverage gates |
| `npm run test:watch` | Testing | Runs tests in watch mode |
| `npm run lint` | Lint | `tsc --noEmit` and ESLint (type-aware rules) |
| `npm run typecheck:test` | Lint | Type-checks tests and scripts (`tsconfig.test.json`) |
| `npm run format` / `format:check` | Formatting | Prettier |
| `npm run verify` | Gate | Lint, type checks, formatting, tests with coverage, build |
| `npm run build` | Build | Cleans `dist/` and compiles `src/` |
| `npm run docs:tools` | Docs | Regenerates [`docs/tools.md`](docs/tools.md) and the role tables of the [runbook](docs/operations.md#roles-at-sap) |
| `npm run perf` | Performance | Load test against a local stub ([docs/performance.md](docs/performance.md)) |

### Local Development & Typecheck

Run the server directly with TypeScript execution:

```bash
# Start server in development mode (STDIO)
npm run dev

# Or run with live-reloading in Streamable HTTP mode
npm run run:streamable-http

# Lint, type checks, formatting, tests with coverage and build — the CI gate
npm run verify
```

### Running the Test Suite

The tests run with Vitest and never touch the network: a global guard fails any test that opens a connection to a non-loopback host, and SAP is replaced by MSW, a stubbed `fetch` or a local stub server. The suite has these layers:

- **Characterization**: the tool catalogue and the outbound request (method, URL, header names) of every tool action, compared with immutable Phase 0 golden files (`tests/characterization`).
- **Unit and property tests** for the OData builder, error model, redaction, access classification and configuration (`tests/core`).
- **Security regressions** for each finding of the review (`tests/security`, `tests/regression`).
- **Fault injection** against a local stub SAP server: 5xx, 429 with `Retry-After`, stalled bodies, slow headers, malformed JSON, oversized bodies, connection resets, token expiry, circuit breaker, bulkhead and cancellation (`tests/resilience`).
- **Transport integration**: STDIO and Streamable HTTP as child processes, with real JWTs from a local issuer (`tests/integration`, `tests/transports`).
- **Observability**: log schema, secret scanning of all log output, audit records, metrics and an end-to-end trace (`tests/observability`).

```bash
# Run test suite once
npm test

# Run tests in watch mode
npm run test:watch
```

Coverage gates are enforced in CI (`vitest.config.ts`).

### Building for Production

Compile TypeScript to JavaScript in the `dist` directory:

```bash
npm run build
```

Verify production entry points run cleanly:

```bash
# STDIO entry point
npm run start:stdio

# Streamable HTTP entry point (http://127.0.0.1:3001/mcp) — needs MCP_AUTH_* or MCP_ALLOW_UNAUTHENTICATED=true
npm run start:streamable-http
```

### SAP API definitions

`specs/` holds SAP's published API definitions (OpenAPI and Swagger YAML) for each service. They are the reference for the requests the tools send: `tests/conformance/` compares every request with them, and `npm run verify` fails on one that SAP doesn't publish ([ADR 0015](docs/adr/0015-published-requests-only.md)). They are not compiled or shipped. The types once generated from them were never used and have been deleted ([ADR 0010](docs/adr/0010-generated-code-and-sse.md)).

---

## Docker & Containerization

The multi-stage `Dockerfile`:
- uses `node:24-alpine` pinned by digest (Dependabot updates it) and applies Alpine security updates while building;
- installs production dependencies in a build stage and ships only Node.js, the compiled `dist/` and those dependencies: npm, npx, Corepack and Yarn are not in the image;
- runs as the unprivileged `node` user under `tini`, works with a read-only root filesystem (`--read-only --tmpfs /tmp`), and declares a `HEALTHCHECK` against `/livez`;
- defaults to Streamable HTTP on port 3000 with `HOST=0.0.0.0`; it still requires authentication or the explicit opt-out.

### 1. Pull the Docker Image from GHCR

The server is distributed as a pre-built container image via the GitHub Container Registry.

```bash
docker pull ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:latest
```

### 2. Run Container in STDIO Mode

The image's default command starts Streamable HTTP, so name the STDIO entry point explicitly:

```bash
docker run -i --rm --no-healthcheck \
  --env-file .env \
  ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:latest \
  node dist/index.js
```

### 3. Run Container in Streamable HTTP Mode (Port 3001)

```bash
docker run -d --rm \
  --name sap-mcp-http \
  --read-only --tmpfs /tmp \
  -p 127.0.0.1:3001:3001 \
  -e PORT=3001 \
  -e MCP_AUTH_ISSUER=https://idp.example.com \
  -e MCP_AUTH_AUDIENCE=https://mcp.example.com/mcp \
  -e MCP_ALLOWED_HOSTS=mcp.example.com \
  --env-file .env \
  ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:latest
```

Check liveness and readiness:
```bash
curl http://localhost:3001/livez
# {"status":"ok"}
curl http://localhost:3001/readyz
# {"status":"ready"}
```

### 4. Kubernetes

[`deploy/kubernetes`](deploy/kubernetes/README.md) is an example with two stateless replicas in a namespace that enforces the restricted Pod Security Standard: read-only root filesystem, probes, graceful shutdown, a PodDisruptionBudget and a NetworkPolicy. CI deploys it to a kind cluster.


---

## MCP Client Configuration Guide

Below are production configuration snippets for connecting the server to standard MCP clients. Replace `/path/to/sap-integration-suite-mcp-server` with your absolute repository path.

### Claude Desktop

Edit your Claude Desktop configuration file:
- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "sap-integration-suite": {
      "command": "node",
      "args": [
        "/path/to/sap-integration-suite-mcp-server/dist/index.js"
      ],
      "env": {
        "SAP_CPI_URL": "https://<tenant>.it-cpi018.cfapps.<region>.hana.ondemand.com/api/v1",
        "SAP_CPI_TOKEN_URL": "https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token",
        "SAP_CPI_CLIENT_ID": "sb-cpi-client",
        "SAP_CPI_CLIENT_SECRET": "cpi-secret",

        "SAP_APIM_URL": "https://<region>apiportal.cfapps.<region>.hana.ondemand.com",
        "SAP_APIM_TOKEN_URL": "https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token",
        "SAP_APIM_CLIENT_ID": "sb-apim-client",
        "SAP_APIM_CLIENT_SECRET": "apim-secret",

        "SAP_MAX_RESULTS": "50",
        "LOG_LEVEL": "info"
      }
    }
  }
}
```

> **Tip**: The package also installs a `sap-integration-suite-mcp-server` command (STDIO), so `"command": "npx", "args": ["-y", "sap-integration-suite-mcp-server"]` works without cloning. To run from source without compiling, use `npx tsx`:
> ```json
> "command": "npx",
> "args": ["tsx", "/path/to/sap-integration-suite-mcp-server/src/index.ts"]
> ```

### Cursor IDE

Create or update `.cursor/mcp.json` in your workspace or global Cursor settings:

```json
{
  "mcpServers": {
    "sap-integration-suite": {
      "command": "node",
      "args": [
        "/path/to/sap-integration-suite-mcp-server/dist/index.js"
      ],
      "env": {
        "SAP_CPI_URL": "https://<tenant>.it-cpi018.cfapps.<region>.hana.ondemand.com/api/v1",
        "SAP_CPI_TOKEN_URL": "https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token",
        "SAP_CPI_CLIENT_ID": "your-client-id",
        "SAP_CPI_CLIENT_SECRET": "your-client-secret"
      }
    }
  }
}
```

### VS Code (Cline / Roo Code / Claude Dev)

In VS Code with the Cline extension, add the server configuration to your MCP settings file (`claude_mcp_settings.json`):

```json
{
  "mcpServers": {
    "sap-integration-suite": {
      "command": "node",
      "args": [
        "/path/to/sap-integration-suite-mcp-server/dist/index.js"
      ],
      "env": {
        "SAP_CPI_URL": "https://<tenant>.it-cpi018.cfapps.<region>.hana.ondemand.com/api/v1",
        "SAP_CPI_TOKEN_URL": "https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token",
        "SAP_CPI_CLIENT_ID": "your-client-id",
        "SAP_CPI_CLIENT_SECRET": "your-client-secret",
        "SAP_EM_URL": "https://enterprise-messaging-pubsub.cfapps.<region>.hana.ondemand.com",
        "SAP_EM_TOKEN_URL": "https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token",
        "SAP_EM_CLIENT_ID": "your-em-id",
        "SAP_EM_CLIENT_SECRET": "your-em-secret"
      },
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

### Zed Editor

In Zed, add the context server definition to your `settings.json`:

```json
{
  "context_servers": {
    "sap-integration-suite": {
      "command": {
        "path": "node",
        "args": [
          "/path/to/sap-integration-suite-mcp-server/dist/index.js"
        ],
        "env": {
          "SAP_CPI_URL": "https://<tenant>.it-cpi018.cfapps.<region>.hana.ondemand.com/api/v1",
          "SAP_CPI_TOKEN_URL": "https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token",
          "SAP_CPI_CLIENT_ID": "your-client-id",
          "SAP_CPI_CLIENT_SECRET": "your-client-secret"
        }
      }
    }
  }
}
```

### Remote / Network Clients (Streamable HTTP)

When the server runs in a container, a Kubernetes pod or as a service, clients connect over HTTP. Every request must carry `Authorization: Bearer <access token>` issued by the configured issuer for the configured audience; clients that implement MCP authorization discover the issuer from the `401` challenge and the protected-resource metadata. For local experiments only, start the server with `MCP_ALLOW_UNAUTHENTICATED=true`.

#### Streamable HTTP Endpoint

Start the server using `npm run start:streamable-http` (port 3001; the Docker image uses 3000):

```json
{
  "mcpServers": {
    "sap-integration-suite-http": {
      "url": "http://localhost:3001/mcp",
      "headers": { "Authorization": "Bearer <access token>" }
    }
  }
}
```

#### Docker Container (STDIO Pass-Through)

You can also run the containerized server directly through any MCP client supporting child process STDIO:

```json
{
  "mcpServers": {
    "sap-integration-suite": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "--no-healthcheck",
        "--env-file",
        "/path/to/.env",
        "ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:latest",
        "node",
        "dist/index.js"
      ]
    }
  }
}
```

---

## Security & Compliance

- **Who is responsible**: this is community software that you deploy and operate yourself; it is not an SAP product. The split between this project and the operator, and where the server stands on SAP's requirements for third-party MCP servers, is in [section 11 of the operations runbook](docs/operations.md#11-responsibilities).
- **SAP's API Policy**: which rules SAP sets for calling its APIs, what the server does about each one, and what you have to settle before production use is in [SAP's API Policy and this server](docs/sap-api-policy.md).
- **Identity model**: each SAP domain uses one technical identity per process (OAuth2 client credentials or Open Connectors secrets). Every authenticated MCP user acts in SAP with that identity; per-user identity toward SAP is not implemented ([ADR 0011](docs/adr/0011-per-user-identity-toward-sap.md)). The caller is named in this server's logs and [audit records](docs/operations.md#audit-records-of-agent-calls), with the correlation and trace ids sent to SAP. Grant the SAP service keys only the [roles you need](docs/operations.md#roles-at-sap), and use `MCP_TOOL_PROFILE=read-only` for monitoring deployments.
- **Inbound authentication**: the HTTP transport requires OAuth 2.0 bearer tokens issued for this server, or the explicit `MCP_ALLOW_UNAUTHENTICATED=true` opt-out; STDIO relies on the local process boundary. Keep it on behind a gateway and inside a private network ([gateways](docs/gateways.md)).
- **Least exposure to the model**: a caller is offered only the tools and actions its token allows, and message bodies and stored entries are returned only with `MCP_ALLOW_PAYLOAD_ACCESS=true` ([ADR 0013](docs/adr/0013-tool-visibility-and-payload-access.md)).
- **No credential storage**: tokens and CSRF state live in process memory only.
- **Log hygiene**: logs never contain authorization headers, cookies, CSRF tokens, client secrets or request payloads at info level; a test scans all log output for these patterns.
- **Transport security**: SAP service and token URLs must use HTTPS; plain HTTP is rejected by configuration validation except for loopback hosts (local development).
- **Model-facing output**: secrets are masked by default and SAP-sourced text is returned as data. Treat tool results as untrusted input in your agent. [Structured results](docs/operations.md#results-for-programs) keep text by others apart from everything else.
- **Reporting vulnerabilities**: see [SECURITY.md](SECURITY.md).

---

## Further Documentation

- [Operations runbook](docs/operations.md): ports, environment variables, self-check, roles at SAP, probes, metrics, logs, audit records, tracing, scaling and shutdown
- [SAP's API Policy and this server](docs/sap-api-policy.md): SAP's rules, rate limits, the route for agents, bulk reads
- [Identity providers and gateways](docs/gateways.md): Microsoft Entra ID, Azure API Management, the MCP Gateway of SAP Integration Suite
- [Tool reference](docs/tools.md): every tool with access level, annotations and parameters (generated)
- [Architecture decision records](docs/adr/README.md)
- [Performance budgets and capacity model](docs/performance.md)
- [Dependency decision log](docs/dependencies.md)
- [Changelog](CHANGELOG.md), [Contributing](CONTRIBUTING.md), [Security policy](SECURITY.md)

---

## License

This project is licensed under the **Apache License, Version 2.0**. See the [LICENSE](LICENSE) file for details.


