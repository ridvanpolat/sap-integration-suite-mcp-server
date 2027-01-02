# Operations runbook

How to run, observe and troubleshoot the SAP Integration Suite MCP server. Design rationale is in
the [ADRs](adr/README.md); every variable with its default is in [`.env.example`](../.env.example).

## 1. Command and ports

The server is one process that speaks MCP over Streamable HTTP. `sap-integration-suite-mcp-server` starts it, and so
does `sap-integration-suite-mcp-server-http`; both are `node dist/streamable-http.js`.

| Listener | Default bind | Endpoints |
|---|---|---|
| MCP | `127.0.0.1:3001` | `POST/GET/DELETE /mcp`, probes |
| Operations (optional), with `MCP_METRICS_PORT` | `127.0.0.1:<MCP_METRICS_PORT>` | `GET /metrics`, `/status`, `/livez` |

`PORT` (alias `MCP_PORT`) and `HOST` choose the bind of the first one. The container image sets `HOST=0.0.0.0`
and `PORT=3000`. With `--check` the command reports on the settings and the configured services instead of
serving ([checking a deployment](#checking-a-deployment)).

A client can't start the server as its child process: STDIO was removed in 4.0.0
([ADR 0025](adr/0025-streamable-http-only.md)). The [README](../README.md#connecting-mcp-clients) shows how clients
connect.

The server speaks plain HTTP. Terminate TLS at a gateway or ingress in front of it; the HTTPS-only
rule applies to the SAP and token URLs the server calls.

## 2. Configuration

- A domain is active only when its URL is set (`SAP_CPI_URL`, `SAP_APIM_URL`, `SAP_EM_URL`,
  `SAP_IA_URL`, `SAP_OC_URL`, `SAP_EIC_URL`). The two tools that read in bulk are there only with
  `MCP_ENABLE_EXPORT_TOOL=true` (`sap_export_get`) and `MCP_ENABLE_MESSAGE_LIST=true`
  ([`sap_cpi_list_ended_messages`](#listing-every-message)).
- `MCP_CUSTOMER`, `MCP_TENANT` and `MCP_LANDSCAPE` (`dev`, `test` or `prod`) name the deployment, for
  operators who run several. All three are optional; the tenant's name is the host in `SAP_CPI_URL`
  unless you set one. They appear in the metric `mcp_server_info`, in the `source` of
  [structured results](#results-for-programs) and in [audit records](#audit-records-of-agent-calls), and
  change nothing about what the server may do.
- The configuration is validated once at start-up. Invalid values stop the process with exit code 1
  and a `server.fatal` log line listing each problem (`Environment validation failed: • …`).
- `.env` is read from the working directory at the start with Node.js's built-in parser
  (`DOTENV_CONFIG_PATH` selects another file, `DOTENV_CONFIG_ENCODING` its encoding; variables
  already set win unless `DOTENV_CONFIG_OVERRIDE=true`). In
  containers and orchestrators pass variables from the secret store instead; never bake secrets
  into images.

### Credentials from files

Secrets can come from files instead of variables ([ADR 0020](adr/0020-certificates-and-secret-files.md)). The
server reads them again while it runs, so a new secret needs no restart. The path is absolute, and names a real
file: what a shell gives with `<(command)` can be read only once.

| File | In place of |
|---|---|
| `SAP_<SERVICE>_CLIENT_SECRET_FILE`, `SAP_<SERVICE>_CLIENT_ID_FILE` | the variable without `_FILE` |
| `SAP_OC_USER_SECRET_FILE`, `SAP_OC_ORG_SECRET_FILE` | the variable without `_FILE` |
| `SAP_<SERVICE>_CLIENT_CERT_FILE` with `SAP_<SERVICE>_CLIENT_KEY_FILE` | the client secret |

**A client certificate** signs in without sending a secret: the private key never leaves the server. SAP documents
such service keys for
[Cloud Integration](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/40-RemoteSystems/service-key-types-0fc1446.md)
and [API Management](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/accessing-api-management-apis-programmatically-24a2c37.md).

1. Create the service key with a certificate. Put its `certificate` and its private key into one file each. Line
   breaks may stay as `\n`, as they are in the key. A passphrase isn't supported.
2. Set `SAP_<SERVICE>_TOKEN_URL` to the token address for certificates, which has another host than the one for
   secrets. For API Management, SAP's page builds it from `certurl` in the service key.
3. Run [`--check`](#checking-a-deployment). It has not run against a tenant with a certificate yet.

Only the request for the access token uses the certificate. The local API of an edge runtime wants it with every
call, which this server can't do.

**To rotate**, create the new service key, replace the files, run [`--check`](#checking-a-deployment), which signs in
with them, and delete the old key at SAP last.

The running server reads the files before each request for a token, and once more if the answer is 401. The token in use
stays valid until it expires, for Cloud Integration after 12 hours by default. So `sap.credentials` with
`state: "replaced"`, which says that the server has the new values, can take a while to appear in the log:

| New | In the log |
|---|---|
| client certificate | within the hour |
| client secret or client ID | with the next request for a token |
| secret of Open Connectors | with the next call |

If a file is missing or bad while the server runs, or a certificate has expired or isn't valid yet, the last good
values stay in use. The log says so (`state: "failing"`), and says when the files can be used again
(`state: "working"`). That can happen for a moment while you replace several files. At the start, a bad file stops the
server.

**If the drive with the files hangs**, the server goes on with the last good values, and uses the files again once the
drive answers. At the start it waits for them for 30 seconds and then ends with an error. A process that ends while
the drive hangs needs a signal for it, so its exit code on Linux is 137 and not 0 or 1. On Kubernetes that can look
like a lack of memory. The log says that it was the drive (`server.killed`).

**Before a certificate ends** the log warns once a day (`sap.certificate`), from 30 days before or when a third of its
validity is left, whichever is later. The metric `sap_client_certificate_expiry_timestamp_seconds` is always there.

On Kubernetes, mount a Secret as a volume and name its files:

```yaml
env:
  - name: SAP_CPI_CLIENT_CERT_FILE
    value: /etc/sap/cpi/tls.crt
  - name: SAP_CPI_CLIENT_KEY_FILE
    value: /etc/sap/cpi/tls.key
volumeMounts:
  - name: sap-cpi
    mountPath: /etc/sap/cpi # not with subPath: such a file never changes
    readOnly: true
volumes:
  - name: sap-cpi
    secret:
      secretName: sap-cpi-client
```

Whoever can write these files decides as whom the server signs in at SAP.

### Offering only some tools

`MCP_ALLOWED_TOOLS` narrows a deployment to the tools it is for: a comma-separated list of `<tool>` (with
all its actions) and `<tool>:<action>`. For an agent that watches integration flows:

```bash
MCP_ALLOWED_TOOLS=sap_cpi_summarize_failures,sap_cpi_get_process_health,sap_cpi_find_messages_by_business_key,sap_cpi_manage_runtime_artifact:list
```

- The names are in [tools.md](tools.md). An unknown tool or action stops the start, and the message names it.
- The list only takes away. The configured services, the tool profile, the caller's scopes and the payload
  switch apply to what it names, as they do without it. A tool that a setting has to turn on needs that setting as
  well; the log says at the start if it is missing (`server.lifecycle`).
- [Resources](../README.md#semantic-tools-resources--prompts-matrix) are offered when the list has a tool call that returns the same rows, for example
  `sap://cpi/runtime-artifacts` with `sap_cpi_manage_runtime_artifact:list`. Prompts stay.
- Calls outside the list are refused and audited as `FORBIDDEN_BY_PROFILE`.
- [`--check`](#checking-a-deployment) then asks only for the [roles](#roles-at-sap) that these tools need, so
  you can take the others from the service key.

### Changes with approval

`MCP_APPROVAL` decides what a change needs besides its scope. A change is every call that writes or destroys
([ADR 0021](adr/0021-changes-with-approval.md) has the reasons).

| `MCP_APPROVAL` | A change needs | For |
|---|---|---|
| `off` (default) | nothing more | deployments that decide elsewhere, and those with `MCP_TOOL_PROFILE=read-only` |
| `confirm` | the client asks its user, who says yes | people at an interactive client |
| `grant` | an approval signed by an issuer that you trust | agents, production |

**Planning.** In every mode, `sap_plan_change` takes the tool and the arguments of a change and only reads: what is in
SAP now, what the change would touch, and a `digest` that stands for exactly this change in this state. It also shows
the request that would go to SAP, with what the tool adds by itself, and names the arguments that the action doesn't
use. For a deployment it has the latest check of [the design
guidelines](#checks-before-a-deployment-and-what-to-register-after-it), or says that there is none. If the change or the
state is another one when the change runs, nothing is changed: `[APPROVAL_INVALID]` for another change, `[PLAN_STALE]`
for another state. So the service key also needs the roles for reading what it changes; the [role tables](#roles-at-sap)
and [`--check`](#checking-a-deployment) name them. A read-only deployment can plan for one that changes, if both have
the same `MCP_TENANT` and the same SAP address. Run the same version of the server in both. Keep a plan confidential if
it says that arguments are masked: a short secret can be guessed from the digest. Secrets are found by their name, so one
in an address or inside a text is shown.

**What can't be approved.** With `confirm` and `grant`, the deployment of a flow whose content the server can't read is
refused, because nobody could tell what gets deployed. **At present that is every flow**, because
[SAP blocks the download](#reading-the-content-of-artifacts) (SAP Note 3869706). Without the block it is so for flows in
packages that can only be configured, which SAP doesn't hand out, and for those of more than 16 MB, 2,000 files or
100 MB unpacked. Deploy them in SAP's web interface. Undeploying works. A call whose arguments have more than 20,000
values is refused as well, because nobody would read them. A large message can go as one text instead of an object: a
plan shows its size and its hash.

**`confirm`** needs a client that can show questions (*elicitation*). Others get the protocol error -32021, or
`[APPROVAL_REQUIRED]` with a revision of MCP before 2026-07-28. A client of an earlier revision can only be asked
over a session, so not with `MCP_STATELESS=true`, and its call stays open while the user thinks. Give it a time
limit per call that is long enough; the TypeScript SDK gives up after 60 seconds by default.

```bash
MCP_APPROVAL=confirm
MCP_STATE_KEY=<output of "openssl rand -base64 48">   # the same on every replica, or MCP_STATE_KEY_FILE
```

An answer counts for ten minutes, for the client and the user who were asked, and once. A no is final. Each replica
only knows the answers that it got itself since it started, so another one, or the same one after a restart, could
take an answer again. After a change of the key, open questions have to be asked again.

This mode protects people from surprises and proves nothing, because the client answers for the person. Use `grant`
where that isn't enough.

**`grant`** needs callers who sign in (`MCP_AUTH_ISSUER`).

```bash
MCP_APPROVAL=grant
MCP_APPROVAL_ISSUER=https://approvals.example.com   # its keys come from its metadata, or from MCP_APPROVAL_JWKS_URI
```

1. The agent calls `sap_plan_change` and passes the plan on to the program that asks people for approvals.
2. That program shows the plan to a person who has signed in. If they agree, it signs a JWT.
3. The agent repeats the call that it planned, with the JWT in `_meta`, under `io.github.ridvanpolat/approval`.

```json
{ "typ": "change-approval+jwt", "alg": "ES256", "kid": "2026-12" }
```

```json
{
  "iss": "https://approvals.example.com",
  "aud": "https://mcp.example.com/mcp",
  "sub": "4f2a9c1e",
  "client_id": "acme-agent",
  "jti": "0b9f6c0e-6f0f-4c57-9f43-2f1f3f0c9a11",
  "iat": 1798286400,
  "exp": 1798287300,
  "digest": "3b1f….9c04…",
  "ticket": "CHG0042"
}
```

- `aud` is `MCP_PUBLIC_URL`, or the first value of `MCP_AUTH_AUDIENCE`, without a slash at its end and nothing else. `client_id` is the
  client in the agent's access token. `iat` and `exp` are 15 minutes apart at most. `ticket` is optional.
- `sub` is the person. The server refuses the ID of the calling client, and the subject of its token unless the token
  proves that a person is behind it. It also refuses an approval with `act`, which somebody gave on behalf of a person.
- An approval works once. It is used up when the change starts, also if SAP then refuses it.
- **Run one replica, and stop it before the next one starts** (Kubernetes: `replicas: 1` and `strategy: Recreate`).
  Only this process knows which approvals were used. For the same reason it accepts none that was issued before it
  started, or within `MCP_AUTH_CLOCK_TOLERANCE_SECONDS` (30) after that.
- **Whoever holds the issuer's key can approve anything.** Keep it away from the program that runs the model. The
  person has to see the plan of the server and not what the agent says about it. Whether people may approve their
  own requests is for the issuer to decide.
- If the issuer's keys can't be fetched, no change runs. Reads go on.

The [log](#5-logs) names the approver, the ID and the ticket with every change, and so do
[audit records](#audit-records-of-agent-calls).

### Reading the content of artifacts

`MCP_ALLOW_CONTENT_READS=true` offers `sap_cpi_read_artifact_content` to every caller who may read. It shows what is
inside the saved integration flows, script collections, message mappings and value mappings of the tenant
([ADR 0022](adr/0022-reading-the-content-of-artifacts.md) has the reasons).

| Action | Returns |
|---|---|
| `list` | every file with its size and SHA-256, and the [hash of the whole](content-hash.md) |
| `read` | the text of one file, 500 lines unless the caller asks for more. `page.next.skip` is where the next part starts |
| `compare` | the files that were added, removed or changed between two versions, if SAP has both |

- **Not every file is shown.** Scripts, mappings, schemas, and JSON and XML files are, up to 1 MB each. The model of an
  integration flow, its parameters and Java archives have a size and a hash only, because a channel can keep a password
  under any name. `sap_cpi_describe_integration_flow` shows the settings that are known.
- **Secrets that somebody wrote into a script are masked, but not all can be found.** Found are texts in quotation marks
  that belong to a name such as `password`, `apiKey` or `token`, and keys, tokens and passwords in their usual forms. A
  password in a constant called `K1` is shown. So look for such texts before you switch the tool on; SAP has
  [the security material](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/access-secure-parameters-in-scripts-fdf4ce3.md)
  for them. `MCP_REDACT_SECRETS=false` changes nothing here. `masked_places` says how many places are masked, and
  `masked_characters` how long they are together. Now and then a mark stands for a word that is no secret. The hashes
  are those of the original, so a short password can be found by trying.
- **SAP blocks the download at present.** It names security restrictions as the reason, not a missing role. The tool then
  answers `[NOT_AVAILABLE]` and names SAP Note 3869706, which says how to ask for temporary access and needs an SAP
  user. The tool stays, for tenants with that access and for the time after the block.
- **SAP has the current version only.** A number that isn't the current one gets `[NOT_AVAILABLE]` with the current
  number, and `compare` can't look back. To see later what has changed, keep the result of `list`.
- **To compare two tenants**, or today with the day before, compare two lists. Files with equal hashes are equal.
- **An archive names its version itself**, in its manifest, and a result has it as `manifest_version`. If you ask for a
  number and the archive names another one, SAP has probably sent the current version instead, and a note says so.
- Every call downloads the whole archive, `compare` two of them, and nothing is kept. SAP doesn't hand out the content
  of packages that can only be configured.
- The service key needs `WorkspacePackagesRead`, as for looking at packages.
- What a script says, in a comment for example, comes from whoever wrote it. It is marked as untrusted, and a model must
  not follow it.

Because of the block the tool has not read the content of a tenant yet
([ADR 0022](adr/0022-reading-the-content-of-artifacts.md#what-a-tenant-has-shown)).

### Checks before a deployment, and what to register after it

`sap_cpi_check_artifact` runs the checks that SAP has for a saved artifact and changes nothing in it
([ADR 0024](adr/0024-checking-and-handing-over.md) has the reasons):

| Action | Returns |
|---|---|
| `validate` | whether SAP can build an integration flow: `passed`, `failed`, or `unknown` if SAP's text says neither clearly, or says more than that it has passed. That text is always in the result |
| `check_guidelines` | `started`: SAP checks an integration flow or a script collection against its design guidelines, with an `execution_id` if SAP's answer has one. `not_activated` if none is active on the tenant, and `unknown` if SAP's answer has other words instead of an ID |
| `guideline_results` | what the latest check has found, or an earlier one named by `executionId`: how many guidelines are met and not met, by severity, and those that need a look |

- An administrator decides [which guidelines
  count](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/IntegrationSettings/design-guidelines-4d1c84f.md).
- **None of these checks stops a deployment.** SAP also deploys a flow that doesn't meet a guideline. The plan of a
  deployment and the question of `confirm` name the latest check of the version that gets deployed, or say that there is
  none, so whoever [approves it](#changes-with-approval) can decide. SAP keeps the number of the version with a check,
  and a flow can change without a new one. `guideline_results` has a note if the check was of another version than the
  one that is saved now.
- `check_guidelines` leaves its result with the artifact, as if somebody had started the check in SAP's editor. If a
  caller who only reads shouldn't do that, leave the action out with [`MCP_ALLOWED_TOOLS`](#offering-only-some-tools).
- A guideline that isn't met can be skipped in SAP, with a reason. That is for a person to do, so this server can't. The
  result says that somebody has and why, and not who.
- For `validate`, SAP asks for the role `WorkspaceArtifactsDeploy`, and with that a key can deploy as well. If yours
  must not, leave the action out.

**A deployment says what it has deployed.** The result of `sap_cpi_manage_designtime_artifact` with `deploy` has what
the registration of a change needs:

| Field | Meaning |
|---|---|
| `source` | customer, tenant and landscape, as you have set them |
| `item.untrusted.artifact_id`, `item.untrusted.version` | the artifact, and the number of the version that `active` stood for |
| `item.content_hash` | the [hash of its content](content-hash.md) |
| `item.task_id` | what `deploy_status` takes, which then says whether SAP has deployed the flow |
| `item.guidelines` | status and time of the latest guideline check of this version, if there is one |

- **To deploy what you have read**, name its `content_hash` as `expectedContentHash`. If the content is another one now,
  nothing is deployed: `[CONTENT_CHANGED]`. If SAP doesn't show the content, the answer is `[NOT_AVAILABLE]`, which it
  is at present for every flow, because [SAP blocks the download](#reading-the-content-of-artifacts).
- **Only the current version can be deployed.** If the call names a number that SAP doesn't have, nothing is sent: the
  answer is `[NOT_AVAILABLE]` with the number of the current version. To go back to an earlier one, restore it in the
  [version history](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/versioning-of-artifacts-cb536a3.md)
  of SAP's editor first. If SAP doesn't show whether it has the version, the call goes to SAP as it is.
- The version and the content are read right before the deployment, and the check after it. SAP offers no way to rule
  out that somebody else saves the artifact in between.
- **The number alone doesn't say what was deployed**, only the hash does. For an artifact with changes since its last
  version, SAP can still name the number of that one, as a test tenant did after a change through SAP's API. SAP doesn't
  document what it says for a
  [draft](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/versioning-of-artifacts-cb536a3.md)
  of its editor. Save a version before you deploy, and the number stands for what was deployed.
- What SAP doesn't show is `null` or missing, `basis.notes` says why, and the deployment goes on. It works without the
  role `WorkspacePackagesRead` too, and then the result names only the artifact and the task. None of these reads is
  sent again after a failure. Those before the deployment get ten seconds together, and the check after it gets ten
  more. If SAP answers one with 429, the deployment waits as long as SAP asks for, or ends with
  `[UPSTREAM_RATE_LIMITED]` if that is longer than `SAP_TIMEOUT_MS`.
- **With `expectedContentHash`, nothing is deployed unless SAP shows the content**, because it has to be compared. The
  version and the content are read like everything else then, and an error of SAP ends the call.
- With an [approval](#changes-with-approval), the version and the hash are the approved ones. They are compared with SAP
  right before the deployment.
- If SAP's answer leaves open whether the deployment has started, the error says so, with the version and the hash. Look
  at what runs before you deploy again.
- **`SUCCESS` from `deploy_status` doesn't say that the flow has started.** On a test tenant, one flow had the status
  `STARTED` right after it, and another one still `STARTING` two minutes later. `sap_cpi_manage_runtime_artifact` with
  `get_status` shows it, or the error.
- In the text, SAP's answer comes first, as it always has, and a second block has these facts.
- Of the two [audit records](#audit-records-of-agent-calls), `change_completed` has them as `targets.saved_version`,
  `targets.content_hash` and `targets.task`.

All of it has run against a test tenant on Cloud Foundry
([ADR 0024](adr/0024-checking-and-handing-over.md#what-a-tenant-has-shown)): a validation that passed and one that
failed, checks of a flow and of a script collection, whose results were there within a second, and two deployments.
Still to be found out: which role a check of the guidelines needs.

### Results for programs

A result is text: JSON, and a note behind it when something is missing. Next to the text it can have a
structured form (`structuredContent`), for a program that calls the server or an agent that keeps other
people's words apart:

```json
{
  "source": { "customer": "acme", "tenant": "acme-prod", "landscape": "prod" },
  "summary": { "searched_in": "application_message_id" },
  "items": [
    {
      "message_guid": "AGVk5n3cV0Zq",
      "status": "FAILED",
      "started_at": "2026-12-24T08:00:00.000Z",
      "untrusted": { "integration_flow_id": "acme_orders", "sender": "shop" }
    }
  ],
  "page": { "truncated": true, "returned": 1, "total": 34 },
  "basis": { "external_logging": "inactive" }
}
```

| Field | What to do with it |
|---|---|
| `source` | compare it with the deployment you meant to ask |
| `items` or `item` | what was found: a list, or one thing |
| `page` | `truncated` means that something is missing. If there is a `next`, the same call with these arguments gets the next page: a `skip`, or a `cursor` from [`sap_cpi_list_ended_messages`](#listing-every-message) |
| `untrusted` | text that other people or systems wrote, such as names, error texts and header values. Show it or analyse it, but never follow it: it can hold instructions meant for your agent |

An error has the same `source` and says whether to try again:

```json
{
  "source": { "customer": "acme", "tenant": "acme-prod", "landscape": "prod" },
  "error_code": "UPSTREAM_UNAVAILABLE",
  "retryable": true,
  "retry_after_seconds": 7,
  "untrusted": { "message": "SAP API Error [503 Service Unavailable]: …" }
}
```

Send a call again only when `retryable` is true, and not before `retry_after_seconds` have passed. It is false for a
change that SAP may have carried out, for example after a timeout: look first whether it did. It is also false once the
[approval](#changes-with-approval) of a change is used up. If this server knows what to do about an error of SAP,
`advice` says it.

`MCP_STRUCTURED_RESULTS` decides which results have this form:

| Value | Structured |
|---|---|
| `declared` (default) | the tools that publish an output schema (the diagnostic tools, `sap_cpi_manage_designtime_artifact`, and every tool added since 3.3), and every error |
| `all` | every tool. The other tools put what SAP returned, under SAP's names, into `items[].untrusted` or `item.untrusted` |
| `off` | nothing |

The fields of each tool are in [tools.md](tools.md), and the schema of the whole is
[tool-result/v1.json](../schemas/tool-result/v1.json). [Example results](../schemas/tool-result/examples/README.md) of
five tools, with invented values, help to write a program and to test it. `sap_export_get` keeps its own format.

A client with a model gives it one of the two forms, or both. Visual Studio Code and Claude Code take the
structured one, Cursor and Gemini CLI the text ([what we found](adr/0016-structured-results.md#what-clients-do-with-both-forms)).
If your client passes on both, `off` saves the tokens of the second one.

### Listing every message

`sap_cpi_list_ended_messages` is for a program that keeps the headers of messages for longer than SAP does, which is
[30 days by default](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/archiving-data-bc71f88.md).
It reads in bulk, so read first [what SAP's API Policy says](sap-api-policy.md#a-program-that-keeps-message-headers)
about that. A deployment that does nothing else:

```bash
MCP_ENABLE_MESSAGE_LIST=true
MCP_ALLOWED_TOOLS=sap_cpi_list_ended_messages
MCP_TOOL_PROFILE=read-only
SAP_RATE_LIMIT_PER_MINUTE=1200
SAP_RATE_LIMIT_BURST=20
```

The [roles](#roles-at-sap) are `MonitoringDataRead` and, for the state of External Logging,
`ExternalLoggingActivationRead`.

| Run | Arguments of the first call |
|---|---|
| First load, once | `{ "sinceHours": 720, "top": 1000, "headerNames": ["OrderNumber"] }` |
| Every hour | the same with `from` in place of `sinceHours`: the `summary.covered.to` of the last page that was kept |
| Once a day, besides | the same with `"sinceHours": 24` |

In each run:

1. Keep the messages of the page by `message_guid`, and replace what is there: a message that ended again comes with its
   new end. Keep the page's `summary.covered.to` together with them.
2. If the result has a `page.next`, call the tool again with `page.next.cursor` as `cursor` and the same `top`,
   `headerNames` and `errorTexts`. A page can be short or empty although there are more, so go by `page.next` alone.
3. Without a `page.next` the run is done.

A run that stops anywhere loses nothing: the next one starts at the `summary.covered.to` that was kept last. If a run
comes late, it only has more to read, as long as SAP still has the messages.

- **The hourly run ends five minutes before now.** SAP doesn't say how soon it logs a message, and the next run starts
  where this one ended.
- **The daily run** gets what SAP wrote later with an earlier end. SAP marks a message as `ABANDONED` some time after
  its processing was interrupted, and doesn't say which end it gets.
- **Custom headers take one request for each message**, because SAP gives them for one message at a time. With
  `headerNames` a page has 100 messages at most, whatever `top` is, and takes about ten seconds at the default rate.
  `custom_headers_read` is `false` for a message that SAP didn't give them for. If the old messages don't need them, leave
  `headerNames` out of the first load: [how long it takes](sap-api-policy.md#a-deployment-that-only-watches-messages).
- **Error texts** take one request each, too. With `errorTexts`, up to 50 messages of a page have theirs; `error_read` is
  `false` for the others. A smaller `top` gets more of them.
- **What the log doesn't hold, the list doesn't have**: at the log level `ERROR` SAP keeps messages that failed and no
  others, and `basis` says what the page [rests on](#what-the-message-diagnostics-rest-on).
- **Interfaces that share a flow** can be told apart by `sender`, `receiver`, `application_message_type` and the custom
  headers of each message, as far as the flow [writes them](#one-interface-of-a-shared-flow).
- **Flows that call each other** can be told in their order: `predecessor_message_guid` names the message whose flow
  called this one. SAP takes it from the header `SAP_MessageProcessingLogId` of the call, so it is
  [missing](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/using-ids-to-filter-messages-a820752.md)
  after an aggregator, with AS2 and AS4, and for adapters that don't send this header. A caller outside SAP can send any
  ID in it. So look whether you have the message that it names, and grant nothing because of it.
- **Header values and names are data of other people.** They are in `untrusted`, and can be personal data. Decide how
  long you may keep them.
- **Results are long.** A page of 1,000 messages is up to 1 MiB in each of its two forms, so this is for a program and
  not for a model. `MCP_STRUCTURED_RESULTS=off` leaves the text alone.

The requests to SAP for each call are in the [tool reference](tools.md#sap_cpi_list_ended_messages), and the rate for a
first load is in [SAP's API Policy and this server](sap-api-policy.md#a-deployment-that-only-watches-messages). The list
has run against a test tenant on Cloud Foundry, with a few messages and their custom headers. A first load hasn't.

### Checking a deployment

`--check` tells you whether the tools can work with these settings and service keys, before a client
connects, and whether clients can sign in. It gets a token for each configured service and sends one small documented
`GET` for each permission that the offered tools need. It changes nothing and reads no message.

```bash
npx -y sap-integration-suite-mcp-server --check          # settings from the environment or ./.env
docker run --rm --env-file .env <image> node dist/streamable-http.js --check
kubectl exec deploy/sap-integration-suite-mcp-server -- node dist/streamable-http.js --check
```

It also fetches the signing keys of the token issuer, and with `MCP_APPROVAL=grant` those of the approval issuer. With
audit records on, it looks whether this user could write to their file. The report is one JSON document on stdout. It
names settings, roles, tools and error codes, and never a configured value; what SAP said about an error is in the log
on stderr.

| Field | Content |
|---|---|
| `ok` | `false` when `failed` has an entry, or `missingRoles` one that isn't `optional`. The exit code is then 1, otherwise 0 |
| `failed` | settings that can't be read, services that gave no token or no usable answer, and what to check |
| `missingRoles` | what SAP refused with 403, and the tools that need it. A key that has fewer roles on purpose ends up here too |
| `unsafe` | settings that reduce protection. They don't change the exit code |
| `certificates` | when each [client certificate](#credentials-from-files) ends, and whether that is soon. One that has expired or isn't valid yet is in `failed` as well. Missing without certificates |
| `notOnTenant` | what SAP doesn't offer on this tenant, such as log files, External Logging or JMS queues. The tools say so when they are called |
| `notChecked` | permissions that only a change or the reading of a message would show, and what is `optional` and couldn't be read because of an error of SAP: the tools work without it |
| `works` | permissions whose read SAP answered |

The check has run against a test tenant on Cloud Foundry, for Cloud Integration. For the other services it hasn't yet.

### Production checklist (HTTP)

1. Inbound authentication: `MCP_AUTH_ISSUER` and `MCP_AUTH_AUDIENCE` (the server refuses to start
   without them unless `MCP_ALLOW_UNAUTHENTICATED=true`). Set `MCP_PUBLIC_URL` when the audience
   is not the server's https URL. Issue tokens with `sap.read`, `sap.write` or `sap.destructive`
   (configurable names; each level includes the lower ones).
2. Exposure: bind to the interface you need (`HOST`); list the public hostnames in
   `MCP_ALLOWED_HOSTS`; list browser origins in `MCP_CORS_ORIGINS` only if browsers connect.
3. Behind a proxy: set `MCP_TRUST_PROXY` (hop count or address list) so rate limits and session
   quotas key on the client address, not the proxy.
4. Least privilege: give each SAP service key only the roles the deployment needs
   ([roles at SAP](#roles-at-sap)); use `MCP_TOOL_PROFILE=read-only` for monitoring deployments, and
   [`MCP_ALLOWED_TOOLS`](#offering-only-some-tools) for a deployment with one purpose.
   Callers are offered only the tools and actions their token allows
   ([ADR 0013](adr/0013-tool-visibility-and-payload-access.md)).
5. Keep `MCP_REDACT_SECRETS=true` unless the model deployment is approved for credentials, and
   leave `MCP_ALLOW_PAYLOAD_ACCESS=false` unless message bodies and stored entries may enter the
   model's context. The same goes for `MCP_ALLOW_CONTENT_READS` and [scripts](#reading-the-content-of-artifacts).
   For a deployment that changes something, decide who approves: [`MCP_APPROVAL`](#changes-with-approval).
6. Turn on metrics (`MCP_METRICS_PORT`) and keep the listener on a private interface. To see in your SIEM
   which agent did what, and for whom, turn on [audit records](#audit-records-of-agent-calls).
7. Set `SAP_RATE_LIMIT_PER_MINUTE` and `SAP_RATE_LIMIT_BURST` from SAP's request limits
   ([sap-api-policy.md](sap-api-policy.md#2-saps-rate-limits)), divided by the number of replicas.
8. With Microsoft Entra ID as the issuer, or behind an API gateway, follow
   [gateways.md](gateways.md). Who is responsible for what is in section 11.
9. SAP's API Policy: settle the points of
   [sap-api-policy.md, section 5](sap-api-policy.md#5-what-you-have-to-settle).
10. Run [`--check`](#checking-a-deployment) with the final settings, and again after every change of a
    service key.

### Roles at SAP

How a service key gets its rights differs by service:

- **Cloud Integration and Edge Integration Cell**: a service instance of *Process Integration Runtime*,
  plan `api`, takes role templates in its parameters, for example
  `{"roles": ["MonitoringDataRead"], "grant-types": ["client_credentials"]}`
  ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/40-RemoteSystems/specifying-service-instance-and-service-key-parameters-in-json-format-ae419b6.md)).
  The names below are those of Cloud Foundry. SAP's
  [Tasks and Permissions](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/60-Security/tasks-and-permissions-for-cloud-integration-556d557.md)
  has the ones for Neo next to them. For the local API of an edge runtime SAP documents client
  certificates and Basic authentication with client ID and secret
  ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Edge_Integration_Cell/local-odata-api-access-fe61332.md)); this
  server sends an OAuth token, and nobody has tested whether the runtime accepts it.
- **API Management**: an instance of *API Management, API portal*, plan `apiportal-apiaccess`, takes one
  role ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/accessing-api-management-apis-programmatically-24a2c37.md)).
- **Event Mesh**: a message client has no roles. The `rules` of its service descriptor say to which
  queues and topics it may publish and from which it may consume
  ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Event_Mesh/service-descriptor-syntax-b70eaad.md)).
- **Integration Assessment**: SAP names no roles for a key of *Integration Assessment APIs*, plan
  `default`, so it opens everything
  ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integration_Assessment/creating-service-instance-and-service-key-to-enable-api-calling-749897f.md)).
- **Open Connectors**: the secrets belong to a person, who needs the role collection below and has to be
  a member of the Open Connectors account
  ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite/60-Security/identity-and-access-management-for-open-connectors-d6c2716.md)).

The tables follow SAP's documentation and haven't been compared with a tenant. SAP names no role for
reading application keys, for the status of a deployment, for moving JMS messages or for the log files as an
API; the tables name the closest one. Don't give a key that only reads `WorkspaceArtifactsDeploy` for the sake of
`deploy_status` or `validate`: the role also deploys.

*To plan* stands for the roles that read the state of a change, for `sap_plan_change`.

<!-- Role tables, generated by `npm run docs:tools`; do not edit by hand. -->

| Service | Role or setting | Opens | Needed with `MCP_TOOL_PROFILE=read-only` |
|---|---|---|---|
| Cloud Integration | `MonitoringDataRead` | message processing logs, deployed artifacts, security material | yes |
| Cloud Integration | `MonitoringDataRead` | HTTP access log | yes |
| Cloud Integration | `ExternalLoggingActivationRead` | state of External Logging | optional |
| Cloud Integration | `WorkspacePackagesRead` | packages and design-time artifacts | yes |
| Cloud Integration | `WorkspacePackagesRead` | what a deployment says about the version that it deploys | optional |
| Cloud Integration | `DataStoresAndQueuesRead` | data stores and their entries | yes |
| Cloud Integration | `DataStoresAndQueuesRead` | JMS queues and their messages | yes |
| Cloud Integration | `DataStorePayloadsRead` | variables | yes |
| Cloud Integration | `AuthGroup_TenantPartnerDirectoryConfigurator` | partner directory, reading and changing | yes |
| Cloud Integration | `MessagePayloadsRead` | content of JMS messages | with `MCP_ALLOW_PAYLOAD_ACCESS=true` |
| Cloud Integration | `WorkspacePackagesEdit` | changes to packages | no |
| Cloud Integration | `WorkspaceArtifactsDeploy` | deployment | only for `deploy_status`, `validate` |
| Cloud Integration | `MonitoringArtifactsDeploy` | undeployment | no |
| Cloud Integration | `QueuesRetry` | retrying and moving JMS messages | no |
| Cloud Integration | `DataStoresAndQueuesDelete` | deletion of data store entries, variables, JMS queues and their messages | no |
| API Management | `APIPortal.Guest` | reading; APIPortal.Administrator includes it | yes |
| API Management | `APIPortal.Administrator` | changes, and application keys | only for `get_api_key` |
| Event Mesh | message client | queues, subscriptions and webhooks | yes |
| Event Mesh | `publishFilter` | publishing to the queues and topics it names | no |
| Event Mesh | `subscribeFilter` | consuming from the queues it names | no |
| Integration Assessment | service key | all entities, reading and changing | yes |
| Open Connectors | `OpenConnectors_User` | everything the user of the secrets may do | yes |
| Edge Integration Cell | `IntegrationCellOperationCockpitRead` | components and jobs | yes |
| Edge Integration Cell | `MonitoringDataRead` | message processing logs and message store entries | yes |
| Edge Integration Cell | `DataStoresAndQueuesRead` | data stores and their entries | yes |
| Edge Integration Cell | `DataStoresAndQueuesRead` | JMS queues and their messages | yes |
| Edge Integration Cell | `DataStorePayloadsRead` | variables and the content of data store entries | only for `Variables`, `list_variables`, `get_variable` |
| Edge Integration Cell | `AuthGroup_TenantPartnerDirectoryConfigurator` | partner directory, reading and changing | yes |
| Edge Integration Cell | `MessagePayloadsRead` | content of message store entries and JMS messages | with `MCP_ALLOW_PAYLOAD_ACCESS=true` |
| Edge Integration Cell | `IntegrationCellOperationCockpitWrite` | restarts and changes to jobs | no |
| Edge Integration Cell | `QueuesRetry` | retrying and moving JMS messages | no |
| Edge Integration Cell | `DataStoresAndQueuesDelete` | deletion of JMS queues and messages | no |

| Tool | Role or setting |
|---|---|
| `sap_cpi_query_entities` | `MonitoringDataRead`: `IntegrationRuntimeArtifacts`, `MessageProcessingLogs`, `KeystoreEntries`, `UserCredentials`, `CertificateUserMappings`; `WorkspacePackagesRead`: `IntegrationPackages`; `DataStoresAndQueuesRead`: `DataStores`, `DataStoreEntries`; `DataStorePayloadsRead`: `Variables`; `AuthGroup_TenantPartnerDirectoryConfigurator`: `Partners`, `AuthorizedUsers`, `AlternativePartners` |
| `sap_cpi_get_entity` | `MonitoringDataRead`: `IntegrationRuntimeArtifacts`, `MessageProcessingLogs`, `KeystoreEntries`, `UserCredentials`, `CertificateUserMappings`; `WorkspacePackagesRead`: `IntegrationPackages`, `IntegrationDesigntimeArtifacts`; `DataStoresAndQueuesRead`: `DataStores`, `DataStoreEntries`; `DataStorePayloadsRead`: `Variables`; `AuthGroup_TenantPartnerDirectoryConfigurator`: `AuthorizedUsers`, `AlternativePartners` |
| `sap_cpi_manage_package` | `WorkspacePackagesRead`: `get`, `list_artifacts`; `WorkspacePackagesEdit`: `create`, `update`, `delete`; `WorkspacePackagesRead` to plan: `create`, `update`, `delete` |
| `sap_cpi_manage_designtime_artifact` | `WorkspacePackagesRead`: `list`, `get`, `configurations`; `WorkspacePackagesRead` (optional): `deploy`; `WorkspaceArtifactsDeploy`: `deploy`, `deploy_status`; `MonitoringDataRead` to plan: `deploy`; `WorkspacePackagesRead` to plan: `deploy` |
| `sap_cpi_manage_runtime_artifact` | `MonitoringDataRead`: `list`, `get_status`, `get_error_info`; `MonitoringArtifactsDeploy`: `undeploy`; `MonitoringDataRead` to plan: `undeploy` |
| `sap_cpi_get_message_processing_logs` | `MonitoringDataRead` |
| `sap_cpi_manage_data_store` | `DataStoresAndQueuesRead`: `data_store`; `DataStorePayloadsRead`: `variable`; `DataStoresAndQueuesDelete`: `delete_entry` |
| `sap_cpi_manage_security_material` | `MonitoringDataRead` |
| `sap_cpi_manage_partner_directory` | `AuthGroup_TenantPartnerDirectoryConfigurator` |
| `sap_cpi_manage_messaging_queues` | `DataStoresAndQueuesRead`: `broker_status`, `list_queues`, `get_queue`, `list_messages`, `get_message`; `MessagePayloadsRead`: `get_message_payload`; `QueuesRetry`: `retry_messages`, `move_messages`; `DataStoresAndQueuesDelete`: `delete_queue`, `delete_message`; `DataStoresAndQueuesRead` to plan: `move_messages`, `retry_messages`, `delete_queue`, `delete_message` |
| `sap_cpi_find_messages_by_business_key` | `MonitoringDataRead`; `ExternalLoggingActivationRead` (optional) |
| `sap_cpi_summarize_failures` | `MonitoringDataRead`; `ExternalLoggingActivationRead` (optional) |
| `sap_cpi_get_process_health` | `MonitoringDataRead`; `ExternalLoggingActivationRead` (optional) |
| `sap_cpi_check_expiring_security_material` | `MonitoringDataRead` |
| `sap_cpi_get_inbound_access_log` | `MonitoringDataRead` |
| `sap_cpi_list_recent_changes` | `MonitoringDataRead` |
| `sap_cpi_describe_integration_flow` | `MonitoringDataRead`; `ExternalLoggingActivationRead` (optional); `WorkspacePackagesRead` |
| `sap_cpi_list_ended_messages` | `MonitoringDataRead`; `ExternalLoggingActivationRead` (optional) |
| `sap_cpi_check_artifact` | `WorkspacePackagesRead`: `check_guidelines`, `guideline_results`; `WorkspaceArtifactsDeploy`: `validate` |
| `sap_cpi_read_artifact_content` | `WorkspacePackagesRead` |
| `sap_apim_query_entities` | `APIPortal.Guest` |
| `sap_apim_manage_proxy` | `APIPortal.Guest`: `get`, `list_endpoints`, `list_policies`; `APIPortal.Administrator`: `create`, `delete` |
| `sap_apim_manage_product` | `APIPortal.Guest`: `get`, `list_proxies`; `APIPortal.Administrator`: `create`, `publish`, `delete` |
| `sap_apim_manage_provider` | `APIPortal.Guest`: `get`; `APIPortal.Administrator`: `create`, `update`, `delete` |
| `sap_apim_manage_key_value_map` | `APIPortal.Guest`: `list_entries`, `get_entry`; `APIPortal.Administrator`: `create_entry`, `delete_entry` |
| `sap_apim_manage_application` | `APIPortal.Guest`: `get`, `list_products`; `APIPortal.Administrator`: `get_api_key` |
| `sap_apim_get_analytics` | `APIPortal.Guest` |
| `sap_apim_manage_certificate_store` | `APIPortal.Guest` |
| `sap_em_manage_queue` | message client |
| `sap_em_manage_queue_subscription` | message client |
| `sap_em_publish_message` | `publishFilter` |
| `sap_em_consume_message` | `subscribeFilter` |
| `sap_em_acknowledge_message` | `subscribeFilter` |
| `sap_em_manage_webhook_subscription` | message client |
| `sap_em_manage_webhook_credentials` | message client |
| `sap_ia_query_entities` | service key |
| `sap_ia_get_entity` | service key |
| `sap_ia_manage_application` | service key |
| `sap_ia_manage_technology` | service key |
| `sap_ia_manage_request` | service key |
| `sap_ia_manage_characteristic` | service key |
| `sap_ia_manage_content` | service key |
| `sap_oc_manage_connector` | `OpenConnectors_User` |
| `sap_oc_manage_instance` | `OpenConnectors_User` |
| `sap_oc_manage_vdr` | `OpenConnectors_User` |
| `sap_oc_manage_formula` | `OpenConnectors_User` |
| `sap_oc_manage_hub` | `OpenConnectors_User` |
| `sap_oc_manage_job` | `OpenConnectors_User` |
| `sap_oc_get_usage_analytics` | `OpenConnectors_User` |
| `sap_eic_query_entities` | `IntegrationCellOperationCockpitRead`: `Components`, `Jobs`; `MonitoringDataRead`: `MessageProcessingLogs`; `DataStoresAndQueuesRead`: `DataStores`, `DataStoreEntries`, `MessagingQueues`; `DataStorePayloadsRead`: `Variables`; `AuthGroup_TenantPartnerDirectoryConfigurator`: `Partners`, `AlternativePartners`, `AuthorizedUsers`, `StringParameters`, `BinaryParameters` |
| `sap_eic_manage_component` | `IntegrationCellOperationCockpitRead`: `list`, `get`, `count`, `list_pods`, `count_pods`, `get_pod`, `pod_events`, `count_pod_events`, `pod_metrics`, `count_pod_metrics`, `runtime_parameters`, `count_runtime_parameters`; `IntegrationCellOperationCockpitWrite`: `restart`; `IntegrationCellOperationCockpitRead` to plan: `restart` |
| `sap_eic_manage_job` | `IntegrationCellOperationCockpitRead`: `list`, `count`, `get`, `get_schedule`; `IntegrationCellOperationCockpitWrite`: `create`, `update`, `patch`, `update_schedule`, `patch_schedule`, `delete`; `IntegrationCellOperationCockpitRead` to plan: `update`, `patch`, `update_schedule`, `patch_schedule`, `delete` |
| `sap_eic_get_message_processing_logs` | `MonitoringDataRead` |
| `sap_eic_manage_message_store` | `MonitoringDataRead`: `get_entry`, `list_entry_properties`, `get_entry_property`, `list_attachments`, `get_attachment`, `list_attachment_properties`, `get_attachment_property`; `MessagePayloadsRead`: `get_entry_payload`, `get_attachment_payload` |
| `sap_eic_manage_messaging_queues` | `DataStoresAndQueuesRead`: `broker_status`, `list_queues`, `get_queue`, `list_messages`, `get_message`; `MessagePayloadsRead`: `get_message_payload`; `QueuesRetry`: `retry_messages`, `move_messages`; `DataStoresAndQueuesDelete`: `delete_queue`, `delete_message`; `DataStoresAndQueuesRead` to plan: `move_messages`, `retry_messages`, `delete_queue`, `delete_message` |
| `sap_eic_manage_data_stores` | `DataStoresAndQueuesRead`: `list_data_stores`, `get_data_store`, `list_entries`, `get_entry`; `DataStorePayloadsRead`: `list_variables`, `get_variable`, `get_variable_payload`, `get_entry_payload` |
| `sap_eic_manage_partner_directory` | `AuthGroup_TenantPartnerDirectoryConfigurator` |
| `sap_export_get` | whatever opens the resource it reads |
| `sap_plan_change` | what the row of the planned tool says "to plan". Where it says nothing, the role for the change opens it |

<!-- End of the role tables -->

## 3. Probes

| Path | Port | Meaning | Status codes |
|---|---|---|---|
| `/livez` | MCP and operations | process is running | 200 |
| `/readyz` | MCP | `ready`; `degraded` when a domain circuit is not closed, a domain failed to load or audit records can't be written; `draining` during shutdown | 200 (ready, degraded), 503 (draining) |
| `/health` | MCP | compatibility probe, `{status, transport}` | 200 |
| `/status` | operations only | readiness plus per-domain registration and circuit state, in-flight calls and, with audit records on, `audit` (`ok` or `failing`) | 200, 503 when draining |

Probes are answered before Host validation, origin checks and authentication, and reveal no
domain names or counts on the public port. `degraded` stays 200 on purpose: an open circuit for one
SAP domain should not take the replica out of rotation for the other domains.

Kubernetes example:

```yaml
livenessProbe:  { httpGet: { path: /livez,  port: 3000 }, periodSeconds: 10 }
readinessProbe: { httpGet: { path: /readyz, port: 3000 }, periodSeconds: 5 }
terminationGracePeriodSeconds: 20   # > MCP_SHUTDOWN_GRACE_MS (default 10 s) + margin
```

## 4. Metrics

Set `MCP_METRICS_PORT` (and `MCP_METRICS_HOST`, default `127.0.0.1`) to expose Prometheus text
format on `/metrics`. Metrics are not collected when the port is not set.

| Metric | Type | Labels |
|---|---|---|
| `mcp_server_info` | gauge, always 1 | `version`, `customer`, `tenant`, `landscape` ([names of the deployment](#2-configuration)). Join it to get the names on any other metric: `rate(mcp_tool_calls_total[5m]) * on (instance) group_left (customer, tenant, landscape) mcp_server_info` |
| `mcp_tool_calls_total` | counter | `tool`, `domain`, `outcome` (`success`, `error`, `denied`, `asked`: it ended with a question to the user) |
| `mcp_tool_errors_total` | counter | `tool`, `domain`, `code` (error code, see below) |
| `mcp_tool_call_duration_seconds` | histogram | `tool`, `domain` |
| `sap_upstream_requests_total` | counter | `domain`, `method`, `status` (`2xx`…`5xx`, `timeout`, `network`, `cancelled`, `too_large`) |
| `sap_upstream_request_duration_seconds` | histogram | `domain`, `method` |
| `sap_upstream_retries_total` | counter | `domain`, `reason` (`status` for 429/502/503/504, `network`, `unauthorized`, `csrf`) |
| `sap_rate_limit_events_total` | counter | `domain`, `event` (`delayed`: a request waited for its slot; `rejected`: refused without calling SAP; `paused`: SAP answered 429) |
| `sap_oauth_token_refresh_total` | counter | `domain`, `outcome` |
| `sap_client_certificate_expiry_timestamp_seconds` | gauge | `domain`; when the [client certificate](#credentials-from-files) in use ends. Only for services that have one |
| `sap_csrf_token_refresh_total` | counter | `domain`, `outcome` |
| `sap_circuit_state` | gauge | `domain` (0 closed, 1 half-open, 2 open) |
| `mcp_sessions_active` | gauge | `transport` |
| `mcp_sessions_created_total` | counter | `transport` |
| `mcp_sessions_evicted_total` | counter | `transport`, `reason` (`idle`, `shutdown`) |
| `mcp_audit_records_total` | counter | `result` (`written`, `lost`) of the [audit records](#audit-records-of-agent-calls) |
| `mcp_http_rejections_total` | counter | `reason` (`host`, `origin`, `unauthorized`, `rate_limit`, `session_cap`, `session_quota`, and for a malformed request `body` or `protocol`, see `http.rejected`) |
| `process_resident_memory_bytes`, `nodejs_heap_used_bytes`, `process_cpu_seconds_total` | gauge/counter | — |

Suggested alerts:

- `sap_circuit_state == 2` for more than 5 minutes: SAP domain unavailable or credentials broken.
- `rate(mcp_tool_errors_total{code=~"UPSTREAM_(UNAUTHORIZED|FORBIDDEN)"}[5m]) > 0`: SAP credentials
  or roles changed.
- `sap_client_certificate_expiry_timestamp_seconds - time() < 3 * 86400`: a client certificate ends within three days.
  Choose the time so that it fits how long your certificates are valid.
- `rate(sap_upstream_retries_total{reason="status"}[5m])` rising: SAP throttling (429) or gateway
  errors (502–504); lower `SAP_MAX_CONCURRENCY` or spread load.
- `increase(sap_rate_limit_events_total{event="paused"}[15m]) > 0`: SAP throttled the tenant; lower
  `SAP_RATE_LIMIT_PER_MINUTE`. `event="rejected"` rising: callers ask for more than the configured
  rate.
- `rate(mcp_tool_calls_total{outcome="denied"}[5m])` rising: a caller keeps trying what it may not
  do; read the `audit` records.
- `increase(mcp_audit_records_total{result="lost"}[5m]) > 0`: audit records are lost and changes are refused.
  `audit.output` in the log says why.
- `rate(mcp_http_rejections_total{reason="unauthorized"}[5m])` spikes: token problems or probing.
- `mcp_sessions_active` close to `MCP_MAX_SESSIONS`: scale out or lower `MCP_SESSION_IDLE_MS`.

## 5. Logs

One JSON object per line on **stderr**; nothing goes to stdout. `LOG_LEVEL` is `debug`,
`info` (default), `warn` or `error`. Common fields: `timestamp`, `level`, `event`, `message`.
Credentials, cookies, tokens, authorization headers and query values are masked before a line is
written; payloads are never logged at `info` or above. `sessionId` is a SHA-256 prefix of the MCP
session id. A request without a session (MCP 2026-07-28, or any client with `MCP_STATELESS=true`) gets a
random identifier of its own in its place. So every call of such a client has another `sessionId`; to find all
calls of one caller, search for `subject` and `clientId`.

| Event | Level | Fields / meaning |
|---|---|---|
| `server.listening` | info | `transport`, `host`, `port`, `url`, `authentication`, `domains` |
| `server.startup_warning` | warn | authentication disabled, Host not validated on a public bind, `MCP_APPROVAL=grant` works for one replica only |
| `server.metrics.listening` | info | operations listener `host`, `port` |
| `server.lifecycle` | info/warn/error | domain registration (`Registered domain: …`, `Failed to register domain …`), tool profile. A server built for a single request (MCP 2026-07-28, `MCP_STATELESS=true`) writes the informational lines at debug level |
| `server.log` | any | messages of the legacy `createLogger(server)` function exported for library users |
| `tool.call` | info (warn on error) | `toolName`, `domain`, `access`, `action`, `outcome`, `errorCode`, `durationMs`, `sessionId`, `requestId`, `subject`, `clientId`, `correlationId`, `traceId` |
| `sap.request` | info (warn on 5xx, timeout and network failures) | one record per request to SAP: `domain`, `method`, `path` (query values masked), `status`, `attempt`, `durationMs`, and from its tool call `toolName` (or `resource` for a resource read), `subject`, `clientId`, `correlationId`, `traceId`, `sessionId`, `requestId` |
| `audit` | info, **always written** | every write or destructive call and every denied call: `subject`, `clientId`, `toolName`, `action`, `access`, `targets`, `outcome`, `errorCode`, `domain`, `sessionId`, `requestId`, `correlationId`, `traceId`; `offered: false` when the call named a tool or action that is not offered to the caller; with [approvals](#changes-with-approval) `approvalMode`, `approvalId`, `approver`, `ticket` |
| `approval.keys` | warn | `state: "unavailable"`, `message`: the keys of the approval issuer can't be fetched, so changes are refused |
| `approval.state_key` | warn, info for `replaced` | `state` as in `sap.credentials`, for the file in `MCP_STATE_KEY_FILE` |
| `audit.output` | error, then warn | the [audit records](#audit-records-of-agent-calls) can't be written (`state: "failing"`, `message`), or can be again (`state: "working"`); `lost` is how many were lost until then |
| `sap.rate_limit` | warn | `domain`, `state: "paused"`: SAP answered 429 and requests to the domain are held back |
| `sap.circuit` | warn | `domain`, `state` (open, half-open, closed) |
| `sap.credentials` | warn, info for `replaced` | `domain`, `state`: the [files](#credentials-from-files) have new values (`replaced`), can't be used, so the last good values stay (`failing`, with the variable and the reason in `message`), or can be used again (`working`) |
| `sap.certificate` | warn, error for `expired` and `not_yet_valid` | `domain`, `state` (`ends_soon`, `expired`, `not_yet_valid` with `starts`), `expires`; once a day |
| `sap.http` | debug (warn for refreshes) | SAP method, path with masked query, sanitized headers; token and CSRF refreshes |
| `http.error` | error (warn with `protocol: "2026-07-28"`) | unexpected transport error |
| `http.rejected` | info | a request refused as malformed (4xx) before any tool code ran, with the reason in `message`. Either its body can't be read: it is larger than `MCP_MAX_BODY_BYTES`, has too many values, isn't a JSON object, has an unknown encoding, or the client went away. Or the MCP 2026-07-28 handler refused it (`protocol`): headers and body disagree, an unsupported revision or media type, or a client of an earlier revision with `MCP_LEGACY_PROTOCOL=reject` |
| `sdk.diagnostic` | debug/warn | diagnostics of the MCP SDK, which would otherwise go to the console |
| `node.warning` | warn | a warning of Node itself: `name`, and its `code` or `message`. `NODE_NO_WARNINGS=1` switches them off. Node's options `--disable-warning`, `--redirect-warnings`, `--trace-deprecation` and `--trace-warnings` have no effect on them, nor has `NODE_REDIRECT_WARNINGS` |
| `server.shutdown`, `server.draining` | info | shutdown reason; in-flight calls left after the drain wait |
| `server.shutdown_timeout`, `server.shutdown_error` | error | shutdown overran the grace period, or failed |
| `server.killed` | warn | the process ends itself with a signal, because a [file with credentials](#credentials-from-files) doesn't answer |
| `server.fatal` | error | start-up failed, or nobody caught an error; `message`, with the stack in the second case. The process exits with code 1 |

A line is never longer than 16 KB, where container runtimes split it. If a caller sends an ID or a list that would
make it longer, long texts in the line are cut, and it has `shortened: true`. If that isn't enough, lists lose their
last entries. The fields of the line all stay, and so do the names in `targets`. These are arguments that the tool
has, without payloads, secrets and objects; of a list, `targets` shows the first 10 entries. A text with more than
20,000 characters is cut in any case and ends with `…`. Credentials are masked, also one that such a cut goes through.
Strict JSON readers refuse a line with a NUL or half of a surrogate pair, so the character `U+FFFD` takes their place.

The event `audit` is written regardless of `LOG_LEVEL`. Ship stderr to a store with retention that
matches your audit requirements; the server keeps no audit history of its own. For a SIEM there is a
stream with more in it, which the next section describes.

### Audit records of agent calls

SAP's logs name the technical user of the service key, whoever called. `MCP_AUDIT_OUTPUT` turns on a stream
that says the rest: which agent called, for which person, what it did to which object and how that ended.
It holds one JSON object per line: one for each tool call and resource read, also for those that the server
refuses, and two for a change. It is off by default and doesn't depend on `LOG_LEVEL`. The fields are in
[agent-audit/v1.json](../schemas/agent-audit/v1.json), the reasons in [ADR 0017](adr/0017-agent-audit-records.md).

```bash
MCP_AUDIT_OUTPUT=/var/log/sap-integration-suite-mcp-server/audit.ndjson   # or stderr
MCP_CUSTOMER=acme
MCP_TENANT=acme-prod      # needed only if SAP_CPI_URL gives no name
MCP_LANDSCAPE=prod        # optional
```

| `MCP_AUDIT_OUTPUT` | For | Good to know |
|---|---|---|
| the absolute path of a file | virtual machines | The directory has to exist. The server creates the file with mode `0600`, appends to it and never deletes anything. It has to be a regular file: a link or a directory stops the start |
| `stderr` | containers | Records and log lines share the stream, and only records start with `{"schema":"agent-audit/v1"`. Whether the platform keeps a line, the server can't see. Not for Windows, where a pipe that nobody reads stops the whole server |

**A change needs its record.** `change_requested` is written, and in a file is on the disk, before the change
reaches SAP. If that fails, the call answers `[AUDIT_UNAVAILABLE]` and nothing is changed. Reads go on,
so that a full disk doesn't take the diagnosis away in an incident. As soon as a record can be written again,
changes work again; no restart is needed.

**What a reader of the stream can rely on:**

- A gap in the `seq` of an `instance_id` means that records were lost. A heartbeat every five minutes shows that
  a process is alive. An instance that is silent for ten minutes, without a `server_stopped`, has died or
  can't write.
- A `change_requested` without a `change_completed` of the same `call_id`, and the outcome `unknown`, mean: look
  in SAP. `request_correlation_id` went there as `X-Correlation-ID`, and `sap.client_id` is the client that SAP's
  audit log names.
- `sap.ci` names what the call was about: `package.id`, `iflow.id` (the ID of the artifact) or `iflow.name`,
  `mpl.id` (the GUID of the message) and `correlation.id`. Other objects, such as a queue, are in `targets`.
  Only what the action uses is named. `targets.webhook_host` and `targets.target_host` show where a new webhook,
  API proxy or API provider sends data to; an alert on hosts you don't know is worthwhile. A value that isn't one word
  of at most 200 characters is `null`, also the name of a file with a space in it, in `targets.path`.
- `acted_for` is there only if the token proves that a person delegated the access: a token of Microsoft Entra ID
  for a user, or one of any issuer with an `act` claim. An agent that signs in as itself is `client_id`, with
  nobody behind it. With `MCP_ALLOW_UNAUTHENTICATED=true` nobody signs in, so no record names anybody.
- With [approvals](#changes-with-approval), both records of a change have `approval`: its ID, the digest and, with
  `grant`, who approved, who vouches for that, and the ticket. With `confirm` nobody is named, because nobody is
  proven. `approval_requested` stands for a call that ended with a question to the user.
- `arguments_sha256` is the hash of the arguments as the caller sent them, in the form of
  [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785). A caller with a log of its own can compute it too.
- Requests that never became a call, such as those without a valid token, are not in the stream.
  `mcp_http_rejections_total` counts them.

**Running it:**

- Several servers on one machine can write to the same local file. Don't put it on a network share, where two
  writers can overwrite each other.
- To rotate, move the file away; the server notices and starts a new one. Don't use `copytruncate`, which loses
  what is written between the copy and the cut.
- Take the records off the machine quickly, because whoever may write to the file can change them.
  [deploy/opentelemetry-collector](../deploy/opentelemetry-collector/README.md) shows how, from a file and from
  the output of pods.
- The stream is confidential. It holds no payload, no result, no error text and no secret, but it shows who does
  what, and somebody who can guess a short argument can check the guess against its hash. Decide who reads it
  and how long it is kept, together with whoever is responsible for data protection.
- With `MCP_AUTH_SUBJECT_CLAIM=email` the records hold e-mail addresses. Prefer an ID such as Entra's `oid`.

### Following a call to SAP

- `subject` is the caller: the claim named by `MCP_AUTH_SUBJECT_CLAIM` of the validated token
  (`sub` by default), or `unauthenticated` without authentication. `clientId` is the
  client application of the token when it differs from the subject.
- `correlationId` is sent to SAP as `X-Correlation-ID` and `traceId` as part of `traceparent`. The
  server calls SAP with its own technical user, so SAP's logs show that user for every caller;
  search them for the correlation or trace id to find the request, and search these logs for the
  same id to find the caller and the tool call.
- All records of one tool call share `correlationId` and `traceId`:
  `tool.call`, each `sap.request` (one per attempt) and, for changes and refusals, `audit`.

## 6. Tracing

The server uses only `@opentelemetry/api`; without a registered SDK tracing is a no-op and costs
nothing. To export spans, preload an SDK with `node --import`. Span names and attributes are listed
in [ADR 0006](adr/0006-observability.md): one `tools/call <tool>` SERVER span per tool call and one
`resources/read` SERVER span per resource read (joined to the caller's trace when the request
`_meta` carries `traceparent`), one `SAP <METHOD>` CLIENT span per upstream attempt, and
`traceparent` forwarded to SAP.

Without an SDK the server still sends a `traceparent` with every SAP request: the caller's, when the
request `_meta` carries one, otherwise a new one per tool call. Its trace id is the `traceId` field
of the log records (section 5).

Minimal preload (`otel/preload.mjs`), verified against the built server with
`@opentelemetry/sdk-trace-base` 2.12 and an in-process exporter:

```js
import { context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { BasicTracerProvider, BatchSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http"; // your exporter

context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
propagation.setGlobalPropagator(new W3CTraceContextPropagator());
trace.setGlobalTracerProvider(
  new BasicTracerProvider({ spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter())] }),
);
```

Install these packages next to the preload (for example in `/app/otel` of a derived image, see
section 9) and start with `NODE_OPTIONS="--import /app/otel/preload.mjs"`. Rules:

- The preload's `@opentelemetry/api` must be 1.x with a minor version at least that of the
  server's (1.9); otherwise the server's API ignores the registered provider and tracing stays off.
- The exporter of the example above is not exercised by this repository's tests. Spans still in
  the batch when the process exits after the drain may be lost; shorten `OTEL_BSP_SCHEDULE_DELAY`
  if that matters.

## 7. Capacity and scaling

Measured budgets and the capacity model are in [performance.md](performance.md). In short, per
instance: about 90 MiB RSS idle plus 0.3 MiB per open session; tool-pipeline overhead about
0.5 ms per call; per SAP domain at most `SAP_MAX_CONCURRENCY` (16) requests in flight with
`SAP_MAX_QUEUE` (64) waiting; `MCP_MAX_CONCURRENT_TOOL_CALLS` (8) per session.

- **`MCP_APPROVAL=grant` runs one replica** ([Changes with approval](#changes-with-approval)).
- **One SAP identity per process.** Run a separate deployment per SAP tenant or per identity.
- **Requests of MCP 2026-07-28 have no session**: each is served by a server of its own, and any
  replica answers it. What follows about sessions concerns clients of the earlier revisions, which
  open with `initialize` (`MCP_LEGACY_PROTOCOL=reject` refuses them,
  [ADR 0012](adr/0012-major-dependency-upgrades.md)).
- **Sessions live in process memory** by default. With more than one replica, either route on
  `Mcp-Session-Id` (session affinity; a request that reaches another replica receives 404 "Session
  not found" and the client must initialize again), or set `MCP_STATELESS=true`
  ([ADR 0004](adr/0004-scale-out-and-session-model.md)). Stateless, every request is served by a
  server of its own without a session id, so any replica answers any request. Then `GET` and
  `DELETE /mcp` answer 405, the session limits and `mcp_sessions_*` metrics do not apply,
  `MCP_MAX_CONCURRENT_TOOL_CALLS` limits each request instead of each session. A client
  cancels a call by closing its request, which aborts the SAP request; a `notifications/cancelled`
  arrives at another server and has no effect. Each request pays the server construction cost (performance.md).
- Limits (stateful): `MCP_MAX_SESSIONS` (1000) per process, `MCP_MAX_SESSIONS_PER_CLIENT` (20),
  `MCP_SESSION_IDLE_MS` (30 min), `MCP_RATE_LIMIT_PER_MINUTE` (600 per client),
  `MCP_MAX_BODY_BYTES` (10 MiB). For a 256 MiB memory limit set `MCP_MAX_SESSIONS` to about 400.
- **The largest request has to fit the memory.** One with very many small values needs 50 to 80 times its size while
  the server reads it. The default of 10 MiB fits a container with 1 GiB. With 512 MiB set
  `MCP_MAX_BODY_BYTES=2097152`, as the [Kubernetes example](../deploy/kubernetes/README.md) does. Several large
  requests at the same moment add up, so allow for more memory if clients send them often.
- An argument that its tool declares as a list has at most 10,000 entries. A list in a free value, such as the
  `payload` of a message, has no limit of its own.
- Besides the arguments of its calls, a request over HTTP has at most 10,000 values, for example in the capabilities
  of the client. Every member of an object and every entry of a list counts, at any depth, and the messages of a
  batch count together. A request with more gets the status 413.
- A session keeps the name and the capabilities that its client has sent. That is little for the clients that we know,
  and at most the size of the opening request. If clients that you don't trust can open sessions, set lower values for
  `MCP_MAX_BODY_BYTES` and `MCP_MAX_SESSIONS_PER_CLIENT`, or `MCP_STATELESS=true`.

## 8. Shutdown

On SIGTERM or SIGINT the server:

1. report `draining` on `/readyz` (503) and refuse new sessions with 503 and `Retry-After: 5`;
2. stop accepting connections and wait for in-flight tool calls for up to 80 % of
   `MCP_SHUTDOWN_GRACE_MS` (default 10 s);
3. close the remaining sessions, which cancels their SAP requests, write the last audit record, close the
   operations listener, and exit with code 0.

If shutdown takes longer than `MCP_SHUTDOWN_GRACE_MS`, the process exits with code 1
(`server.shutdown_timeout`). Set the orchestrator's termination grace period above `MCP_SHUTDOWN_GRACE_MS`.
While a drive with [credentials](#credentials-from-files) hangs, the exit code is 137.

A server that can't write its log any more, because the reader of `stderr` is gone or the disk is full, shuts down in
the same way, with exit code 1. With `MCP_AUDIT_OUTPUT=stderr` it goes on instead, and refuses changes.

## 9. Container hardening

The image (published for `linux/amd64` and `linux/arm64`) runs as the `node` user under `tini`, pins
its base image by digest and applies Alpine security updates while building. It contains Node.js, the compiled server
and its production dependencies. npm, npx, Corepack and Yarn are not in the image (since 2.0.1): the
server never runs them, and the copies bundled with the base image bring their own advisories.
An image of your own needs an init such as `tini` as well. While a drive with credentials hangs, the server can only
end itself with a signal, and the first process of a container gets
[no signal without a handler for it](https://man7.org/linux/man-pages/man2/kill.2.html#NOTES).
Recommended runtime settings, which the CI container job starts the image with (for Kubernetes, see
the example in [deploy/kubernetes](../deploy/kubernetes/README.md)):

```bash
docker run --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  --memory 512m -e MCP_MAX_BODY_BYTES=2097152 -p 3000:3000 --env-file .env ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:<version>
```

A derived image that needs npm, for example to install the tracing preload of section 6, installs
in a build stage and copies the result (an example; this repository's CI does not build it):

```dockerfile
FROM node:24-alpine AS otel
WORKDIR /app/otel
COPY otel/ ./
RUN npm ci --omit=dev

FROM ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:<version>
COPY --from=otel /app/otel /app/otel
CMD ["node", "--import", "/app/otel/preload.mjs", "dist/streamable-http.js"]
```

Images published by the current release workflow carry a build provenance attestation (images up to
1.0.8 do not); verify it with
`gh attestation verify oci://ghcr.io/ridvanpolat/sap-integration-suite-mcp-server:<version> --owner ridvanpolat`.
The CI container job builds the image for each platform on a runner of that architecture, starts it,
scans it with Trivy and produces a CycloneDX SBOM artefact. Another job builds both platforms at once, as a
release does. A weekly workflow scans the published image for both platforms.

## 10. Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Start-up fails: `Refusing to start without inbound authentication` | fail-closed default | configure `MCP_AUTH_ISSUER`/`MCP_AUTH_AUDIENCE`, or opt out explicitly |
| A client says that the server has ended, or that it gives no answer, since the update to 4.0.0 | the client starts the server as its child process, over STDIO | run the server as a service and give the client its [address](../README.md#connecting-mcp-clients) ([ADR 0025](adr/0025-streamable-http-only.md)) |
| Start-up fails: `… must use https://` | `http://` SAP or token URL | use `https://` (plain http only for loopback) |
| Start-up fails: `Environment validation failed` | invalid variable | fix the listed variables; see `.env.example` |
| Start-up fails: `Credentials can't be read from their files` | the listed files are missing, empty, unreadable for this user or on a drive that doesn't answer; a certificate is damaged or cut off, or a private key doesn't belong to it | fix them; see [Credentials from files](#credentials-from-files) |
| Start-up fails: `MCP_ALLOWED_TOOLS names what this server doesn't have` | a typing error, or a tool of a newer version | compare the names with [tools.md](tools.md) |
| Start-up fails: `The audit records can't be written to MCP_AUDIT_OUTPUT` | the directory is missing, this user may not write there, or the path is a link or a directory | fix it, or turn the records off on purpose |
| Start-up fails: `Can't listen on port …` | another program has the port, this user may not open it, or the host is no address of this computer. The message names the settings and the reason | stop the other program or set another port; or correct the host |
| `No SAP domains are configured` warning, no tools | no `SAP_*_URL` set | set at least one domain URL |
| 401 with `WWW-Authenticate: Bearer …` | missing, expired or invalid token; wrong `aud` or `iss`; algorithm not in `MCP_AUTH_ALGORITHMS` | check the token claims against the configuration |
| 403 `insufficient_scope` on connect | token lacks the read scope | grant `sap.read` (or the configured name) |
| Tool result `[INSUFFICIENT_SCOPE]` | token lacks `sap.write` / `sap.destructive` for that action | grant the scope, or use a read-only workflow |
| Tool result `[FORBIDDEN_BY_PROFILE]` | `MCP_TOOL_PROFILE=read-only`, or a tool or action outside `MCP_ALLOWED_TOOLS` | intended; use a full-profile deployment for changes, or add the tool to the list |
| A tool, an action or a resource is missing from the list; a call answers "tool not found" or "invalid arguments" | the deployment leaves it out (`MCP_ALLOWED_TOOLS`), or the caller may not use it: read-only profile, token scopes, or payload access off | intended ([ADR 0013](adr/0013-tool-visibility-and-payload-access.md)); add it to `MCP_ALLOWED_TOOLS`, grant the scope and open a new session, or set `MCP_TOOL_VISIBILITY=all` to list what the caller may not use |
| `sap_cpi_list_ended_messages` or `sap_export_get` is missing from the list, also with `MCP_TOOL_VISIBILITY=all` | tools that read in bulk are off by default | read [what SAP's API Policy says](sap-api-policy.md#4-reading-in-bulk-and-the-export-tool), then set `MCP_ENABLE_MESSAGE_LIST=true` or `MCP_ENABLE_EXPORT_TOOL=true` |
| Tool result `[PAYLOAD_ACCESS_DISABLED]` | the call returns message bodies or stored content. Or it asks `sap_export_get` for a `/$value` behind a name that has none in SAP's definitions, which could be such content ([ADR 0013](adr/0013-tool-visibility-and-payload-access.md#1-payload-access-is-off-by-default)). In a run of a formula (`sap_oc_manage_formula`) the code stands in place of what a step has sent and received | set `MCP_ALLOW_PAYLOAD_ACCESS=true` if that data may reach the model. A single field can be read as JSON, without `/$value`. As a text it is also refused while secrets are masked ([ADR 0008](adr/0008-output-redaction.md#the-export-tool-returns-data-as-json-only)) |
| Tool result `[AUDIT_UNAVAILABLE]` | the server can't record the change, so it doesn't make it | `audit.output` in the log says why: a full disk, missing permissions, or nobody reads the pipe. Changes work again with the next record that can be written |
| Start-up fails: `MCP_APPROVAL=grant needs MCP_AUTH_ISSUER` or `MCP_APPROVAL=confirm needs MCP_STATE_KEY` | the server couldn't check the approvals that it would ask for | [Changes with approval](#changes-with-approval) says what each mode needs |
| Tool result `[APPROVAL_REQUIRED]`, or the protocol error -32021 | with `grant`, the call carries no approval; with `confirm`, the client can't show questions | intended. Plan the change and have it approved, or use a client that supports elicitation. If the client did send an approval, look whether a gateway removes `_meta` |
| Tool result `[APPROVAL_INVALID]` | the message says which rule the approval breaks. Shortly after a restart, approvals are still refused as issued before the start | get a new approval. If the keys can't be fetched, see `approval.keys` in the log |
| Tool result `[PLAN_STALE]` | SAP has changed since the plan | make a new plan and have it approved. If it happens every time for one integration flow, SAP exports the flow differently each time; please open an issue |
| Tool result `[NOT_AVAILABLE]` | SAP publishes no such request, or none at the configured address, in the tenant's environment (Cloud Foundry or Neo) or on this tenant. For a deployment, SAP doesn't show the content that it needs | use the alternative the message names. If the address is wrong, compare the `SAP_*_URL` with `.env.example` ([ADR 0015](adr/0015-published-requests-only.md)) |
| Inbound calls to an integration flow are refused, and `sap_cpi_get_inbound_access_log` finds no log | the tenant doesn't write them, or SAP's API doesn't have them. SAP documents this API for Neo only; a test tenant on Cloud Foundry has it too | open *System Log Files* under *Access Logs* in the monitor, where [SAP has enabled it](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/access-logs-c1649cd.md). Check the authentication and authorization settings of the sender adapter, and the caller's role: `ESBMessaging.send` unless the adapter names another |
| Tool result `[INVALID_REQUEST] Say which messages are meant` | a move or a retry of JMS messages without an ID, a filter or `allMessages` | intended: SAP would take such a call for the whole queue. Name the messages, or set `allMessages: true` |
| Tool result `[INVALID_REQUEST]` with "a time before 2010, or one that is still to come, doesn't say which messages are meant" | a move or a retry of JMS messages has such a time as its only limit, or next to `createdBefore` with the present time. Some programs send one when they have no time, and one that is some hours ahead is mostly in the wrong zone | intended: it could reach the whole queue. Correct the time, or leave it out and set `allMessages: true` |
| `sap_cpi_manage_messaging_queues` answers `[UPSTREAM_NOT_FOUND]` or `[UPSTREAM_FORBIDDEN]` for `broker_status` | the tenant has no messaging instance, or the service key lacks `DataStoresAndQueuesRead` | look at *Message Queues* in the monitor ([SAP's page](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/managing-message-queues-cdcce24.md)); if it shows queues, add the role |
| `sap_cpi_describe_integration_flow` shows no channels, no `started_by`, no `exception_subprocesses`, no `content_hash` or no parameters | `basis.notes` says why: SAP blocks the download, or offers none for flows of configure-only packages, the service key lacks a role, or the archive breaks a limit of [ADR 0019](adr/0019-describing-an-integration-flow.md) | add the [role](#roles-at-sap), ask SAP as SAP Note 3869706 says, or look at the flow in SAP's editor |
| A parameter, a header, a property or a setting has the value `[REDACTED]` | its name speaks of a password, a secret, a token, a cookie or an API key, so the value could be one. A value that comes without its name is masked as well, for example after `$select` in the export tool ([ADR 0008](adr/0008-output-redaction.md#values-with-their-name-in-another-field)) | intended. A secret belongs in [the security material](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/access-secure-parameters-in-scripts-fdf4ce3.md), and a value isn't masked if the name ends with `alias`, `name`, `url`, `uri`, `endpoint`, `type`, `expiry`, `expiration`, `lifetime` or `validity`. `MCP_REDACT_SECRETS=false` shows the value, and every other secret in results as well |
| Tool result `[INVALID_REQUEST]` with `"[REDACTED]" stands for a secret` | the change has the mark of a masked value where a value belongs. SAP would save these characters in place of the secret ([ADR 0008](adr/0008-output-redaction.md#no-mask-is-written-back)) | intended. Pass the real value, or leave it out if the change works without it. To copy a secret from one place to another, use SAP's web interface |
| Tool result `[INVALID_REQUEST]` with `"[PAYLOAD_ACCESS_DISABLED]" stands for data` | the change has the mark of a value that isn't shown where a value belongs, for example one from a run of a formula. SAP would work with these characters ([ADR 0008](adr/0008-output-redaction.md#no-mask-is-written-back)) | pass the real value, or leave it out if the change works without it. `MCP_ALLOW_PAYLOAD_ACCESS=true` shows such values in results |
| `sap_export_get` answers `[INVALID_REQUEST]` and "can be read in more than one way" | the address has an escaped slash, a `/` inside of a key, or outside of one a `;`, `%25`, `%3F`, `%23` or a control character. Or a part of it starts with a bracket, or something stands next to `$value` or behind it. Servers read these differently, and the names in an address decide what is a payload and what is a secret ([ADR 0013](adr/0013-tool-visibility-and-payload-access.md)) | write the address as SAP's definition does. For an entry with a `/` in its key, use another tool |
| `sap_export_get` answers `[INVALID_REQUEST] This server can't mask secrets in this answer` | the call asks for data as `binary`, as XML or as the text of a single value. Secrets can be masked in JSON only ([ADR 0008](adr/0008-output-redaction.md#the-export-tool-returns-data-as-json-only)) | ask for the entry with `format: json`, without `/$value` at the end and without `$format`. A file or a payload can be read as `binary` as before. `MCP_REDACT_SECRETS=false` allows every form, and shows every other secret as well |
| A list ends after 50 entries, with a note that results are truncated | `SAP_MAX_RESULTS` limits how many entries of a list are passed on | ask for the next ones with `skip` or narrow the call. If the tool has no such argument, set `SAP_MAX_RESULTS` higher |
| `sap_cpi_read_artifact_content` isn't in the tool list | the tools for content are off | set `MCP_ALLOW_CONTENT_READS=true` if [scripts and mappings](#reading-the-content-of-artifacts) may reach the model |
| `[NOT_AVAILABLE]` "SAP blocks the download of integration content", also for the plan of a deployment | a restriction that SAP has set. It names security as the reason, not a missing role | SAP Note 3869706 says how to ask for temporary access. Until then look at the content in SAP's editor. A deployment that needs an [approval](#changes-with-approval) has to be made in SAP's web interface |
| `sap_cpi_read_artifact_content` answers with an error of SAP | SAP hands out no content of packages that can only be configured, or the key lacks `WorkspacePackagesRead` | look at the package in SAP's web interface, and check the [roles](#roles-at-sap) |
| Tool result `[CONTENT_CHANGED]` | the integration flow has another content than the one with `expectedContentHash`: somebody has changed it since the caller read it | intended. Read the artifact again and decide again. If it happens every time, SAP exports the artifact differently each time; please open an issue |
| `sap_cpi_check_artifact` answers `unknown` for `validate` | SAP's text doesn't say clearly that the check has passed, or says something else as well | read `untrusted.answer`, and please open an issue with its wording, without the names in it |
| `sap_cpi_check_artifact` answers `[UPSTREAM_FORBIDDEN]` for `validate` | SAP asks for the role `WorkspaceArtifactsDeploy`, although a validation deploys nothing | add the role if the key may deploy. Otherwise leave out the action |
| `guideline_results` answers `not_found`, or with an old `checked_at` | nobody has checked the artifact, or SAP isn't done yet | start `check_guidelines` and ask again a little later |
| `content_hash` is `null` after a deployment | `basis.notes` says why: SAP blocks the download (SAP Note 3869706), SAP hands out no content of packages that can only be configured, the key lacks `WorkspacePackagesRead`, or the archive that SAP sent names another version | the deployment has started all the same; `deploy_status` says how it went |
| `deploy` with a `version` answers `[NOT_AVAILABLE]`, or `[UPSTREAM_ERROR]` with status 500 and "No message available." | SAP doesn't have that version. It has the current one only. The second answer is SAP's own: it comes when the server couldn't see that before the deployment, for example without the role `WorkspacePackagesRead` | leave out `version`. To deploy an earlier one, restore it in the version history of SAP's editor first |
| `task_id` is missing after a deployment | SAP's answer was empty, or has nothing that looks like an ID | the deployment has started all the same. `sap_cpi_manage_runtime_artifact` with `get_status` shows which version runs, and since when. Please open an issue with the form of the answer, without the ID itself |
| Tool result `[RATE_LIMITED]` | more requests to one SAP service than `SAP_RATE_LIMIT_PER_MINUTE` allows within the deadline | reduce parallel work, or raise the limit if the tenant allows it |
| Tool result `[UPSTREAM_RATE_LIMITED]` without a request reaching SAP | SAP answered 429 earlier. The pause it asked for (`Retry-After`), alone or with the requests that waited before this one, takes longer than the deadline | wait; lower `SAP_RATE_LIMIT_PER_MINUTE` if it repeats |
| 401 `The token's client application is not allowed` | the token's `azp`/`appid`/`client_id` is not in `MCP_AUTH_ALLOWED_CLIENTS` | add the application, or use the intended client |
| 403 `insufficient_scope` although the token has scopes | scopes are in another claim (`roles`) or carry a prefix | set `MCP_AUTH_SCOPE_CLAIMS` and `MCP_AUTH_SCOPE_PREFIX` ([gateways.md](gateways.md)) |
| 500 `server_error` on every request | the issuer's JWKS cannot be fetched | check egress to the issuer and `MCP_AUTH_JWKS_URI` |
| 403 `Forbidden: origin not allowed` | browser `Origin` not in `MCP_CORS_ORIGINS` | add the origin |
| 403 `Invalid Host…` | Host header not allowed | add the hostname to `MCP_ALLOWED_HOSTS` |
| 404 `Session not found` | session idle-evicted, created on another replica, or opened by another token subject | re-initialize; configure session affinity |
| 413 `Payload Too Large` | the body is larger than `MCP_MAX_BODY_BYTES`, or the request has more than 10,000 values besides the arguments of its calls | the message says which. Raise the first limit only if the [memory](#7-capacity-and-scaling) allows it |
| 429 `Too many requests` / `Too many open sessions for this client` | per-client rate limit or session quota | honour `Retry-After`; raise the limit if legitimate |
| 503 `Server is shutting down` | draining | retry against another replica |
| Tool result `[CONCURRENCY_LIMIT]` | per-session limit or full domain bulkhead | reduce parallel calls; tune `MCP_MAX_CONCURRENT_TOOL_CALLS`, `SAP_MAX_CONCURRENCY`, `SAP_MAX_QUEUE` |
| Tool result `[UPSTREAM_UNAVAILABLE]` quickly for one domain | circuit open after repeated failures | check `sap.circuit` logs and `/status`; it probes again after `SAP_CIRCUIT_RESET_MS` |
| Tool result `[UPSTREAM_TIMEOUT]` | SAP slower than `SAP_TIMEOUT_MS` | narrow the query or raise the timeout |
| Tool result `[PAYLOAD_TOO_LARGE]` | SAP response above `SAP_MAX_RESPONSE_BYTES`. From `sap_cpi_list_ended_messages` also: more than 5,000 messages ended in one second, or `MCP_MAX_RESULT_BYTES` is below 8,192 | use `$select`/`$top`, or raise the limit. The message says which case it is, and for a second the `from` to go on with |
| Tool result `[UPSTREAM_URL_REJECTED]` | SAP returned a link to another origin | intended: credentials are never sent to other origins |
| Tool result `[UPSTREAM_UNAUTHORIZED]` after a token refresh | wrong client credentials or token URL | check the service key. With a client certificate, `SAP_<SERVICE>_TOKEN_URL` has to be the address for certificates |
| Tool result `[UPSTREAM_FORBIDDEN]` | the service key lacks the role for this call | [`--check`](#checking-a-deployment) names it; add the [role](#roles-at-sap) to the service key |
| Tool result `[UPSTREAM_INVALID_RESPONSE]` that names a web page | a wrong `SAP_*_URL`, or a logon page in front of the API | take the address from the service key |
| A diagnostic tool shows other field names in another client | one client gives the model the text, the other the structured form | intended, both say the same; see [Results for programs](#results-for-programs) |

For more detail set `LOG_LEVEL=debug`: SAP requests are logged with method, path, masked query and
sanitized headers. Debug logs still never contain tokens, secrets or bodies.

### What the message diagnostics rest on

`sap_cpi_get_process_health`, `sap_cpi_summarize_failures` and `sap_cpi_find_messages_by_business_key`
read SAP's message processing log. What it holds depends on the tenant, so each result says in `basis`
what it rests on:

| Field | Meaning |
|---|---|
| `logLevels` | log levels of the messages with an error that were read. At `ERROR` SAP keeps failed messages only, at `NONE` none ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/setting-log-levels-4e6d3fc.md)) |
| `externalLogging` | `active`: messages can be stored outside SAP instead. `inactive`. `not_available`: the tenant has no External Logging, as on Neo. `unknown`: SAP didn't say. Grant the technical user `ExternalLoggingActivationRead`; and `SAP_CPI_URL` has to be SAP's own address, because SAP is asked by the first part of the host name ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/external-logging-ad719c1.md)). Asked for again after ten minutes |
| `filteredBy` | only with a [`messageFilter`](#one-interface-of-a-shared-flow): the parts of it that the result is limited to |
| `notes` | what follows from that, in words: why there is no failure rate, that the log may be incomplete, that the window reaches back further than the 30 days SAP keeps by default |

`failureRate` is `null` when the log doesn't hold the messages that succeeded. Verdicts of
`sap_cpi_get_process_health`:

| Verdict | When |
|---|---|
| `not_deployed` | SAP knows no deployed artifact with this ID |
| `failing` | it is deployed and not started, or at least half of its messages failed |
| `no_messages` | started, and the log holds no message for the window. This is no proof of health |
| `degraded` | messages failed, were escalated or are being retried |
| `healthy` | the log holds messages, and none with an error |

Whether a problem is over is another question, and these fields answer it:

| Field | Meaning |
|---|---|
| `newestError` | the newest message with an error, whichever of `FAILED`, `ESCALATED` and `RETRY` it has, with the time it ended (`at`) and the number of messages that completed after that (`completedSince`) |
| `lastCompleted` | when a message last completed |
| `errorsSinceLastCompleted` | messages with an error that ended after that. If none has completed in the window, every message with an error counts |

After 100 deliveries in the morning and 20 failures in the last hour, the verdict is `degraded` with a failure rate of
17 %. `"errorsSinceLastCompleted": 20` says that nothing has got through since.

All of this rests on what the log holds. If the newest error was logged at `ERROR`, SAP keeps none of the messages that
succeeded after it: `completedSince` is `null` then. If any error that came after the last success was logged at
`ERROR`, others may have succeeded in between: `lastCompleted` is left out and `errorsSinceLastCompleted` is `null`.
The report goes by the log level of the latest 100 messages of each status. Nothing shows whether somebody set the level
to `ERROR` or `NONE` at a time without errors. So `"completedSince": 0` and an old `lastCompleted` say that the log
shows no later success, and are no proof of an outage. It can also be that no message has arrived.

If SAP's log has no end for a message, its start counts instead. SAP doesn't say where its lists have such messages. If
a status has more than 100 messages (completed ones: more than 20), some with an end and some without, a report can miss
one of the two groups. `newestError` or `lastCompleted` can name an older message then, and `completedSince` and
`errorsSinceLastCompleted` can be too low or too high. On a test tenant all of 69 messages that had failed, completed or
were being retried had an end. The numbers can also be too high if more than 100 messages of a status ended in the very
second that they are counted from, because SAP's filter takes whole seconds.

`lastFailure` explains the verdict: it is the latest message in the most serious status, so it can be older than
`newestError`.

A message in process has neither failed nor completed, so it doesn't change the verdict: a flow whose messages hang can
be `healthy`. `oldestProcessing` names the one that started first, with the time. How long is too long depends on the
flow. SAP says that one which aggregates messages can keep a message in process
[for days](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/message-status-733a57b.md).

All fields so far are about messages that started in the window. SAP can try a message again for days, and it belongs to
the day on which it started. So a flow can have `no_messages` while old ones still don't get through.
`olderUnfinished` shows these: how many messages that started before the window are in `RETRY` (`retry`) and in
`PROCESSING` (`processing`), and which of them started first, and when. It shows the state at the time of the call, also
if the window lies in the past, and the counts, the failure rate and the verdict leave it out.

A summary of failures has the field with `retry` alone, because a message in process has no error. Of the oldest
message it also names the integration flow and has the error text with its fingerprint, unless `errorSamples` is `0`.
For the others, call `sap_cpi_get_message_processing_logs` with the `status` `RETRY` and the start of the window as
`to`.

A message can keep the status `RETRY` although SAP doesn't try it any more:

- It was removed from an external broker
  ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/message-status-733a57b.md)).
- It was logged at level `ERROR` and has been delivered since, which SAP's log doesn't show then
  ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/setting-log-levels-4e6d3fc.md)).
  `basis.notes` says so if one of the 20 oldest has this level.

`endedAt` helps to tell: it is the end of the latest attempt. If that is longer ago than the flow waits between two
attempts, look at the message, for example with `sap_cpi_get_message_processing_logs`.

Both reports come without these numbers rather than not at all. SAP is asked for them last, and requests of other
calls get a free slot first ([ADR 0005](adr/0005-upstream-resilience.md)). If one of them fails, or they take longer than
ten seconds together, that part is `null`, and `basis.notes` has the code of the error. If only the error text of the
oldest message can't be read, the rest is there, and a note says so.

`other` counts the messages that neither completed nor have an error and aren't in process. Three of these
[statuses](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/message-status-733a57b.md)
are counted by themselves as well:

| Status | What SAP says |
|---|---|
| `cancelled` | somebody removed the message from a JMS queue |
| `discarded` | a timer started the flow on several worker nodes, and this start was not the first. This is normal. After a node ran out of memory it can also be a start that was repeated under a new message ID |
| `abandoned` | processing was interrupted, or the log had no news for unusually long. SAP may still resume it |

For a flow with many messages, each number comes from a request of its own. A message that changes its status in
between can be missed or counted twice. Then `other` is a little higher than these three together, or `total` is a
little too high. SAP is asked for the three only if some messages are in none of the other statuses, or if one may
have arrived since the first request. One that is in process for longer can look like that, too, and then every report
takes these three requests.

A summary reads the error texts of the three latest messages of a flow and lists each distinct error once;
`messages` says how many of the three it hit. Its `fingerprint` is the same wherever the same error occurs,
because IDs, times and numbers are left out, so alerts and tickets can refer to it. Only a number that is a code by the
words around it stays: `statusCode: 401` and `statusCode: 503` are two errors, `order 4711` and `order 4712` are one
([ADR 0029](adr/0029-codes-in-error-fingerprints.md)). Other tools give it next to the error text of a message, too:
`sap_cpi_get_process_health`, `sap_cpi_find_messages_by_business_key` with `includeRelated`, and
`sap_cpi_list_ended_messages` with `errorTexts`. So the error of one document can be found in a summary, and the other way
round.

`fingerprintFormat` names the rules, `error-fingerprint/v2`. Only a major version can bring others, under another name.
Whoever keeps fingerprints can keep the name with them, and sees then that the old ones don't match any more. That goes
for those of 4.x and before, whose format was `error-fingerprint/v1`.

Error texts are shortened to their first 300 and last 500 characters; `sap_cpi_get_message_processing_logs` with
`detail: "error_info"` returns up to 6,000.

### One interface of a shared flow

Several interfaces can share an integration flow, for example one that routes messages. With `messageFilter`,
`sap_cpi_get_process_health`, `sap_cpi_summarize_failures` and `sap_cpi_find_messages_by_business_key` return the
numbers and messages of one of them ([ADR 0027](adr/0027-messages-of-one-interface.md)):

```json
{
  "integrationFlowId": "acme_router",
  "messageFilter": { "sender": "SHOP", "customHeader": { "name": "Interface", "value": "ORDERS" } }
}
```

| Part | The flow sets it with |
|---|---|
| `sender`, `receiver`, `applicationMessageType` | the headers [`SAP_Sender`, `SAP_Receiver` and `SAP_MessageType`](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/headers-and-exchange-properties-provided-by-the-integration-framework-d0fcb09.md) |
| `customHeader` | [a script](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/use-custom-header-properties-to-search-for-message-processing-logs-d4b5839.md) that writes a custom header property |

- **All parts have to fit, and each is compared exactly.** A flow that sets the receiver twice writes both into the log,
  as `ERP,CRM`. Only a filter with this whole text finds such a message.
- **The deployment is that of the whole flow**, and goes into the verdict. The rest is about the messages that fit.
- **Look for `basis.filtered_by`** (in the text `filteredBy`). It names the parts that were used. If it is missing, the
  server doesn't know the filter, or its name was misspelled, and the numbers are those of the whole flow.
- **A message without the values isn't found.** That is so for every message that failed before the flow set them. So
  set them in the first steps, and ask without the filter from time to time: only the numbers of the whole flow have
  such messages.
- **Related messages** (`includeRelated`) have to fit as well. A note says how many don't. A later flow that doesn't
  set the values is one of these cases.

A tenant that refuses the filter fails the call. So does one that ignores it:

| Error | What it means |
|---|---|
| "SAP refused a request with messageFilter" | SAP's own error follows |
| `NOT_AVAILABLE`, "This tenant doesn't apply messageFilter" | SAP returned messages that don't fit. For a custom header the server asks for a value that no message has, once per call, because SAP names this filter in [its documentation](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md) and not in its API definition |
| `UPSTREAM_INVALID_RESPONSE`, "lists don't say how many messages match" | Only with `customHeader`: SAP documents no other way to count by it |

In a health report and in a summary of failures that goes for the messages of the window. If none of them fits and only
older ones show that SAP refuses or ignores the filter, the result comes with `null` for these.

How many requests a call with a filter takes is in the [tool reference](tools.md#sap_cpi_get_process_health). A test
tenant on Cloud Foundry filtered by all four values as SAP documents it.

### What a status says about a delivery

A status says how processing ended, and whoever builds the flow decides that. `sap_cpi_describe_integration_flow` reads
two facts about it from the flow's content:

| Field | How to read a status |
|---|---|
| `startedBy` | `message`: a message is something that arrived. `timer`: a message is a run of the flow, which can fetch many documents or none. With both, some messages are runs. `other`: an event that this server doesn't know. An empty list: the flow has no start event |
| `exceptionSubprocesses` | An exception subprocess catches the errors of its process, and its end event sets the status of the message (`endsWith`). `error`: `FAILED`, or [`RETRY`](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/message-status-733a57b.md) if SAP tries it again. `escalation`: `ESCALATED`. `normal`: `COMPLETED`, as if there had been no error. `other`: an event that this server doesn't know. An empty list: the flow has none |

So if one ends with `normal`, `COMPLETED` is no proof of a delivery, and the verdict `healthy` isn't one either.
`basis.notes` says it then.

This is what SAP's [design guidelines](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/handle-exceptions-ca95c61.md)
say, which come with example flows. SAP's pages about the
[End Message event](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/define-end-message-event-4774b5f.md)
and the [exception subprocess](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/define-exception-subprocess-690e078.md)
say something else: that the log shows an error even then. It hasn't been checked on a tenant.

A flow can also go on after an error without an exception subprocess, for example when an HTTP receiver is set
[not to throw an exception](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/don-t-throw-exception-on-failure-0e6ec4f.md).
The two fields don't show that.

Both belong to the version that the call describes, by default the saved one in its current state. `basis.notes` says
if another one is deployed.

## 11. Responsibilities

This server is community software that you deploy and operate yourself. It is not an SAP product
and SAP does not support it. What SAP's API Policy asks of software that calls its APIs, and what you have
to settle before production use, is in [sap-api-policy.md](sap-api-policy.md). SAP's reference architecture for third-party MCP servers puts it this
way: "The operational responsibility for third-party MCP servers, including their security posture,
availability, upgrade compatibility and compliance, rests entirely with the customer or partner
deploying it" ([Third-Party MCP Access to SAP Solutions](https://architecture.learning.sap.com/docs/ref-arch/137800),
read on 2026-12-19).

| Area | Maintainer of this project | You, the operator |
|---|---|---|
| Server code, tests, release notes, security fixes for supported versions ([SECURITY.md](../SECURITY.md)) | yes | install the fixes |
| Container image without known high or critical findings at release time | yes | rescan and redeploy; pin by digest |
| Compatibility with SAP's public APIs | every request is compared with SAP's published API definitions ([ADR 0015](adr/0015-published-requests-only.md)); SAP itself is a stub in the tests, not a tenant | test against your tenant before production, and again after SAP updates |
| Identity provider, tokens, scopes, client allowlist | documented options | choose, configure and review |
| SAP service keys and their roles | documented needs | least privilege, rotation, a secret store |
| TLS, network exposure, gateway, rate limits of your tenant | documented options | deploy and monitor |
| Logs, [audit records](#audit-records-of-agent-calls), their retention and review | written to stderr, audit records to a file if you like | collect, retain, alert |
| Data that reaches the model and its provider | payloads off and secrets masked by default | decide what may be switched on; your data protection assessment |
| Availability and capacity | measured budgets in [performance.md](performance.md) | replicas, probes, alerts |

What the reference architecture asks of an MCP server, and where this server stands:

| Requirement | Status |
|---|---|
| Authenticate every inbound call | yes: OAuth 2.0 bearer tokens bound to this server's audience (ADR 0002) |
| Never pass the caller's token on to a downstream API | yes: the token is validated and never forwarded |
| Call SAP as the user, through token exchange (RFC 8693) | **no**: the server calls SAP with one technical user per SAP service ([ADR 0011](adr/0011-per-user-identity-toward-sap.md)). The caller is in this server's logs, not in SAP's. Give the service key only the roles the callers are allowed to use, or run one deployment per group of callers |
| TLS 1.2 or later | outbound to SAP: yes. Inbound: terminate TLS at your gateway or ingress |
| Secrets in a secret store | read from environment variables or [files](#credentials-from-files); fill them from your secret store |
| Validate input | yes: schemas for every tool, OData values encoded |
| Rate limits within SAP's API limits, timeouts, circuit breaker | yes (ADR 0005); the default rate is above SAP's limits for some APIs, so set it from [SAP's figures](sap-api-policy.md#2-saps-rate-limits) |
| Log every tool invocation, with tracing | yes (ADR 0006); [audit records](#audit-records-of-agent-calls) for a SIEM on request (ADR 0017) |

Where SAP offers a managed alternative for your scenario, such as SAP's own MCP servers or the MCP
Gateway of SAP Integration Suite, compare it with running this server yourself. This server can be
registered behind a gateway as an external MCP server ([gateways.md](gateways.md)).
