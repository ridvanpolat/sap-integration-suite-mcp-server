# ADR 0020 — Client certificates, and secrets that change while the server runs

- Status: Accepted
- Related: ADR 0006 (observability), ADR 0011 (technical identity), ADR 0017 (audit records)

## Context

The server signs in at SAP with a client ID and a client secret from environment variables. That has two
weaknesses:

- The secret travels with every token request, and whoever has read it once can use it from anywhere until
  somebody deletes the service key.
- An environment variable is fixed when a process starts. A new secret needs a restart, so secrets are
  replaced rarely.

SAP's [reference architecture](https://architecture.learning.sap.com/docs/ref-arch/137800) for third-party MCP
servers says "Never store long-lived credentials in MCP servers" and "Rotate regularly."

| Fact | Source |
|---|---|
| Cloud Integration offers service keys with a certificate, made by SAP (1 to 365 days) or your own. The client gets an access token with it, and calls the API with the token alone | [SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/40-RemoteSystems/oauth-with-client-credentials-grant-for-api-clients-20e26a8.md), [key types](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/40-RemoteSystems/service-key-types-0fc1446.md) |
| API Management offers them too. The token then comes from another host, `certurl` in the service key, and not from the `tokenUrl` next to it | [SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/accessing-api-management-apis-programmatically-24a2c37.md) |
| Certificates made by SAP's authorization service are valid for 1 to 30 days, 7 by default | [SAP](https://github.com/SAP-docs/btp-cloud-platform/blob/main/docs/50-administration-and-ops/parameters-for-x-509-certificates-managed-by-sap-authorization-and-trust-management-ser-436ed68.md) |
| A client that signs in with a certificate has to send its `client_id` as well | [RFC 8705, section 2](https://www.rfc-editor.org/rfc/rfc8705#section-2) |
| For Event Mesh and Integration Assessment, SAP's pages show keys with a secret only | [Event Mesh](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Event_Mesh/authenticate-your-rest-api-requests-027e47a.md), [Integration Assessment](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integration_Assessment/creating-service-instance-and-service-key-to-enable-api-calling-749897f.md) |
| The local API of an edge runtime takes the certificate with each API call, or Basic authentication. SAP mentions no token there | [SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Edge_Integration_Cell/local-odata-api-access-fe61332.md) |

## Decision

### 1. A certificate can take the place of the client secret

`SAP_<SERVICE>_CLIENT_CERT_FILE` and `SAP_<SERVICE>_CLIENT_KEY_FILE` name two PEM files: the certificate with
its chain, and the private key. Every service with OAuth has them.

- **Only the token request uses them**, over mutual TLS and with the client ID in the form. API calls carry the
  access token, as before.
- The request goes through `node:https`. Node's `fetch` takes a client certificate only from a
  [dispatcher](https://nodejs.org/docs/latest-v24.x/api/globals.html#custom-dispatcher) of the package `undici`,
  which would be a new dependency.
- Deadline, repeats, size limit and metrics are those of today's token request. A redirect isn't followed.
- In a service key, line breaks are written as `\n`. The files may have them in that form too.
- A private key with a passphrase stops the start.
- `SAP_<SERVICE>_TOKEN_URL` has to be the address for certificates, and starts with `https://`. When SAP refuses the sign-in, `--check` names
  this as a possible cause.

### 2. Secrets can come from files

| Variable | Alternative |
|---|---|
| `SAP_<SERVICE>_CLIENT_SECRET` | `SAP_<SERVICE>_CLIENT_SECRET_FILE` |
| `SAP_<SERVICE>_CLIENT_ID` | `SAP_<SERVICE>_CLIENT_ID_FILE` |
| `SAP_OC_USER_SECRET`, `SAP_OC_ORG_SECRET` | `SAP_OC_USER_SECRET_FILE`, `SAP_OC_ORG_SECRET_FILE` |

A later setting that holds a secret gets a `_FILE` variant as well. The client ID is no secret, but a new service
key can bring a new one, and the two have to change together.

The path is absolute, and a line break at the end of the file is ignored. The server doesn't start when

- a file is missing, empty or unreadable,
- a value and its file are both set, or a secret and a certificate,
- a file is set, and another part of the credentials is missing,
- the private key doesn't belong to the certificate, or the chain is damaged, cut off or refused by TLS,
- a file doesn't answer within 30 seconds, as on a network drive that hangs.

The message names the variable and never the content.

### 3. Files are read when they are needed

- **OAuth**: before each token request.
- **Open Connectors**: before a request, if the file has changed. Its secrets go out with every request.
- **Certificates** also once an hour, so that the warning and the metric are right on a server that has nothing to do.
- **After a 401 from the token endpoint** the files are read once more. If they have changed, the request is
  repeated once.
- **Files that are swapped while the server reads them** are read again, so that parts of two keys don't mix.
- **While the server runs, a bad file replaces nothing.** If one is missing, empty or cut off, or if key and
  certificate don't belong together, the last good values stay in use. The same goes for a certificate that has
  expired or isn't valid yet, unless the one in use has expired. The log says so once (`failing`), and once that the
  files can be used again (`working`).
- **A drive that hangs** holds up the first request for five seconds. Until it answers, the last good values stay in
  use and the files aren't read again; then the server uses what it gets. Each read that hangs keeps one of the four
  threads with which Node reads files and looks up host names, so at most two of them read credentials. While both
  hang, the files of all other services aren't read either, and the log says so.
- **Node doesn't end while a thread waits for a drive.** A server that has to stop gives a read that is under way one
  more second, and then ends itself with a signal. Its exit code on Linux is 137 then, and the log says why
  (`server.killed`).

Nothing watches the files. Kubernetes swaps them through a symbolic link and network drives don't report changes,
so a watcher would miss exactly the cases that count.

An access token stays in use until it expires, for Cloud Integration
[after 12 hours](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/40-RemoteSystems/creating-service-instance-and-service-key-for-inbound-authentication-19af5e2.md)
by default. When SAP refuses it earlier, the server gets a new one, with the credentials that the files hold by then.
So after a rotation the client in the files and the client of the token can differ. Audit records name the one of the
token.

SAP ties a CSRF token to a session. When the client changes, the server gets both anew: no write carries the token of
one client and the session of another.

### 4. A warning before a certificate ends

The warning starts 30 days before the end, or when a third of the validity is left, whichever is later. A fixed 30
days would warn from the first day on for a certificate that SAP makes for 7 or 30 days, and nobody reads a warning
that is always there.

| Where | What |
|---|---|
| Log | `sap.certificate` at level `warn`, once a day; at level `error` once it has expired, or as long as it isn't valid yet |
| Metric | `sap_client_certificate_expiry_timestamp_seconds{domain}`, always there, so an alert can have its own limit |
| `--check` | the service and the date; a certificate that has expired or isn't valid yet fails the check |

They name the service and the date, and not the certificate's subject, which contains IDs of the subaccount.

### 5. Not the local API of an edge runtime

There the certificate belongs to every API call and not to the token. That needs another way to send all requests,
and an edge runtime to try it on. It gets its own decision.

## What can go wrong

| Threat | Answer |
|---|---|
| The private key leaks through a log, an error or a record | Messages use the name of the setting, the service and the date, nothing else. The tests search all output for the key, as they do for secrets |
| Somebody who can write the files makes the server sign in as another client | Not prevented here: whoever writes the files owns the identity. Mount them read-only |
| A redirect sends the token request elsewhere | Not followed. The private key itself never leaves the process in TLS |
| A rotation replaces the files one after the other | Key and certificate are compared, and a pair that doesn't match isn't used |
| Files that change all the time cause many token requests | A change alone causes none. The next request that needs a token reads them |

## Decisions for the owner

| Question | Recommended | Alternative |
|---|---|---|
| When does the warning start? | 30 days or a third of the validity, whichever is later | Always 30 days before |
| Is there a file for the client ID as well? | Yes. Otherwise a new service key can need a restart after all | Only for secrets |
| Which services get certificates? | All with OAuth. The runbook names the two for which SAP documents them | Only Cloud Integration and API Management |

## Alternatives considered

- **One file with the whole service key.** Convenient with the cockpit, but each service names the fields
  differently (`key` or `privateKey`, `tokenurl` or `tokenUrl`), and Kubernetes mounts one file per value anyway.
- **The package `undici`** for all requests. It would also cover the edge runtime, for a runtime dependency that
  has to match the version inside Node.js.
- **Reading secrets from a vault.** Each vault needs a client and credentials of its own. Agents that write files
  exist for all of them.
- **A signal or an endpoint that reloads the configuration.** Somebody has to remember to send it.

## Consequences

- Without the new settings nothing changes.
- A deployment can run without a client secret, and a rotation needs no restart.
- Tests make their certificates when they run, so that no private key is in the repository.
- **Not tried on a tenant**: that SAP accepts the token of a certificate on API calls without the certificate, as
  its page for Cloud Integration describes. [RFC 8705, section 3](https://www.rfc-editor.org/rfc/rfc8705#section-3)
  would allow SAP to bind the token to it.
