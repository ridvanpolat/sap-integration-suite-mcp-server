# ADR 0021 — Changes with a person's approval

- Status: Accepted. What it says about STDIO ended with 4.0.0 ([ADR 0025](0025-streamable-http-only.md)): `confirm`
  always needs a state key
- Related: ADR 0002 (inbound authentication), ADR 0003 (access levels), ADR 0007 (error model), ADR 0011 (technical identity), ADR 0016 (structured results), ADR 0017 (audit records), ADR 0019 (content hash)

## Context

Whoever has the right scope can change SAP through this server, and that can be an agent on its own. Annotations
(ADR 0003) let a client ask its user first. Whether it did, the server can't see, and no record says who agreed.

An operator who wants a person to decide about every change needs four things: the person sees what will happen,
what runs is exactly that, it runs once, and the record names the person.

What the protocol and the SDK give, tried with version 2.6.0 of the SDK in both protocol revisions:

| Fact | Source |
|---|---|
| A server can answer a call with `input_required`: a question for the user and a `requestState`, which the client sends back with the answer | [multi round-trip requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr) |
| A server must treat `requestState` as input of an attacker, and has to enforce single use itself | the same |
| The SDK signs and checks `requestState`. Used twice, it is accepted twice | tried |
| A `requestState` that the SDK's own hook rejects never reaches a tool, so it would leave no audit record | tried |
| For clients of the earlier revisions the SDK asks over the open connection. Without a session it can't | tried |
| A client that can't show questions gets the error -32021 in the current revision, and a text without a code in the earlier ones | tried |
| The answer comes from the client. Nothing in it proves that a person saw the question | the specification has no such field |

## Decision

### 1. A plan shows what a change would do

`sap_plan_change` takes the name of a tool and the arguments of a call that writes or destroys, and only reads:

```json
{
  "schema": "change-plan/v1",
  "tool": "sap_cpi_manage_designtime_artifact",
  "action": "deploy",
  "access": "destructive",
  "service": "cloud-integration",
  "digest": "3b1f….9c04…",
  "state": {
    "checked": true,
    "exists": true,
    "content_hash": "5d41…",
    "deployed_at": "2026-12-25T12:00:00.000Z",
    "untrusted": { "saved_version": "1.0.7", "deployed_version": "1.0.6" }
  },
  "impact": { "inbound_endpoints": 1, "messages_24h": 1840, "status": "STARTED" },
  "untrusted": {
    "arguments": { "action": "deploy", "artifactId": "acme_orders", "version": "active" },
    "request": {
      "method": "POST",
      "path": "/api/v1/DeployIntegrationDesigntimeArtifact",
      "query": { "Id": "'acme_orders'", "Version": "'active'" }
    }
  }
}
```

Words of the caller and of SAP stand in `untrusted`, as in every structured result (ADR 0016).

- It shows the arguments that the action uses, as the tool would get them, with defaults, and names those that the
  tool doesn't know and would drop. Secrets are masked in the plan, and the digest covers their real values. Whoever has
  the plan can therefore guess a short secret from the digest, so a plan with masked arguments says that it is
  confidential. Masking goes by names, and by more of them than in results, such as `secretKey` or `signature`. Where SAP
  has the name in another field, as for a string parameter of a partner, that one counts
  ([ADR 0008](0008-output-redaction.md#values-with-their-name-in-another-field)). A secret under another name, in an
  address or inside a text is shown. For a change that has a mask as a value there is no plan
  ([ADR 0008](0008-output-redaction.md#no-mask-is-written-back)).
- **It shows the request that would go to SAP**, with all that the tool adds by itself: a default, a header, or the rest
  of an object that SAP only replaces as a whole. Of a batch it shows the change inside. The arguments alone wouldn't
  tell a person that a tool sends more than was asked for. For every change of every tool, a test checks that the
  request in the plan is the one that the call sends. `sap_em_consume_message` with `autoAcknowledge` is the only call
  that then sends a second one, which acknowledges the message. The ID and the time that `sap_em_publish_message` makes
  up for a CloudEvent are others when the call is made.
- An update sends what the caller names and nothing else. Where SAP resets what isn't sent, or doesn't say whether it
  keeps it, the plan has a note. A formula with new steps or triggers and a product that gets published are replaced as a
  whole, so for them the tool reads the object and sends it back with the change.
- It only names the arguments that the caller sent and the action doesn't use. A caller could put a reassuring text
  there, and the person would take it for a part of the change. The server finds them by letting the tool run up to its
  first change and noting what it reads. So a tool reads only what the action needs, and reads it before that request.
  For every change of every tool, a test checks that an argument counts as unused exactly if it has no effect on what is
  sent. That works for whole arguments and not for fields inside one.
- A file is shown as its size and its SHA-256, and so is the value of a binary parameter. The text in base64 tells a
  person nothing, and could be made to look as if it did. What isn't base64 is refused.
- Arguments with more than 20,000 values can't be planned, and so not approved either. Nobody would read them, and to
  show them would keep the server busy for too long. A large message can go as one text instead.
- It is a call that reads. The client that calls SAP lets it send `GET` only (ADR 0017, section 3).
- A deployment with `MCP_TOOL_PROFILE=read-only` offers it too. So one deployment can plan with a service key that
  reads, and another one, with a key that writes, applies.
- With `MCP_ALLOWED_TOOLS`, only changes on the list can be planned. On a read-only deployment, naming a change
  there doesn't make it callable.
- `impact` tells the person what to expect. It changes all the time, so the digest doesn't cover it.

### 2. The digest has two halves

`digest` is `<request>.<state>`. Both are the SHA-256 of a JSON object in the canonical form of
[RFC 8785](https://www.rfc-editor.org/rfc/rfc8785):

| Half | Covers | When it differs |
|---|---|---|
| request | tenant (`MCP_TENANT`), service, its address (with the path, which names the runtime of an edge), tool, arguments | The approval is for something else: `APPROVAL_INVALID`, before anything is sent to SAP |
| state | what the plan shows as `state` | SAP has changed since the plan: `PLAN_STALE` |

One hash over everything couldn't tell the two cases apart, and the caller has to: the first is a mistake or an
attack, the second needs a new plan.

**What counts as state** is declared for each action, and a test fails for an action without a declaration:

| Action | State |
|---|---|
| deploys an integration flow | saved version, content hash, deployed version, time of the deployment |
| undeploys an integration flow | deployed version, time of the deployment. What is saved doesn't matter for it |
| deletes a package | the package, and the IDs and versions in it |
| changes or deletes any other object | the object as SAP returns it, without links, counters and runtime status. The status counts where the action sets it: a webhook that is paused or resumed |
| creates | that the object doesn't exist yet. Where SAP chooses the ID, there is nothing to look for: `"checked": false` |
| makes something from another object or in it, or runs it | that object, and `object` says which it is: the formula of a new instance, the instance that is run, the resource that is copied, the assessment of a new interface |
| moves, retries, purges or deletes messages in a queue | that the queue or the message exists. The number of messages is `impact`, because in a queue in use it never stays the same |
| publishes, consumes or acknowledges messages, imports content | nothing, because SAP offers no read for it: `"checked": false` |

- A plan asks SAP once for the same thing. So the state is that of the object which the tool has read for its request,
  also when somebody changes it meanwhile.
- When SAP refuses the read, or it fails, there is no plan and no change. That is not the same as `"checked": false`.
- Two kinds of integration flows can't be deployed with an approval, because nobody could tell what gets deployed: those
  of packages that can only be configured, which SAP doesn't let anybody download, and those whose archive this server
  doesn't read. That is one of more than 16 MB, of more than 2,000 files or 100 MB unpacked, in the format ZIP64, or a
  damaged one. With `off` they are deployed as before, and undeploying them always works.
- A value that is masked isn't part of the state, and the plan says so. A short secret could be guessed from its hash.

### 3. Three modes

| `MCP_APPROVAL` | A change needs | Meant for |
|---|---|---|
| `off` (default) | the scope, as today | deployments that decide elsewhere |
| `confirm` | an answer to a question that the client shows to its user | people at an interactive client |
| `grant` | an approval signed by an issuer that the operator trusts | agents, production |

A change is every call with the access level `write` or `destructive`. With `confirm` or `grant` the server needs a
tenant name (`MCP_TENANT`, or its default), as for audit records.

### 4. `confirm`: the client asks its user

1. The server checks whether the client can show questions. If not, it answers with -32021 or, in the earlier
   revisions, with `APPROVAL_REQUIRED`. Nothing has been sent to SAP.
2. It makes the plan and answers with a question: tenant, landscape, tool, arguments, request, state and impact. Words
   of the caller or of SAP stand in quotes, on one line and shortened, so that they can't pass for the server's.
   So do the names of the fields in the request and in SAP's object, because anybody can give them.
   Characters that nobody sees are written as their number. Letters of other alphabets that look alike aren't marked.
   Arguments that the action doesn't use are only named, and the fields of SAP's object have a heading of their own.
3. The client calls again with the answer. The server checks the `requestState`, reads the state once more, and
   makes the change if the digest is still the same.

The `requestState` holds the digest and an ID, is valid for ten minutes, and is bound to the client, the user and the
method. It is signed with `MCP_STATE_KEY` (or `MCP_STATE_KEY_FILE`, ADR 0020): at least 32 bytes, the same on every
replica. HTTP needs the key; on STDIO the server makes one for itself. The server checks it in the tool pipeline and not in the SDK's hook, so that a forged
one gets a stable error code and an audit record.

A no is final: the same question can't be answered with yes afterwards.

**Used twice.** Each replica remembers the IDs in memory until they expire, and that goes for a yes and for a no. Another
replica, or the same one after a restart, doesn't know them. A repeated yes finds a changed state there in most cases.
Where there is no state, such as for a published message, it could run a second time. A yes after a no would count.

**This mode protects people from surprises. It proves nothing**: the client answers for the person, and a client that
wants to can answer without asking.

### 5. `grant`: a signed approval

The call carries a JWT in `_meta`, under `io.github.ridvanpolat/approval`. It is checked with the public keys of
`MCP_APPROVAL_ISSUER`, from its metadata or from `MCP_APPROVAL_JWKS_URI`.

| Part | Rule |
|---|---|
| header `typ` | `change-approval+jwt`, so that no other token of the same issuer passes for an approval ([RFC 8725, section 3.11](https://www.rfc-editor.org/rfc/rfc8725#section-3.11)) |
| header `alg` | an asymmetric algorithm |
| `iss` | `MCP_APPROVAL_ISSUER` |
| `aud` | this server alone, by its public URL |
| `sub` | the person who approved |
| `client_id` | the client that may use it, the same as in the access token of the call |
| `jti` | an ID that is used once |
| `iat`, `exp` | both required, at most 15 minutes apart |
| `digest` | from the plan |
| `ticket` | optional, one word: a change request or an incident |
| `act` | not allowed: whoever acts for a person ([RFC 8693](https://www.rfc-editor.org/rfc/rfc8693#section-4.1)) isn't that person |

**An agent never approves.** The server refuses an approval whose `sub` is the calling client, under any name that the
access token has for it, or a party that acts for somebody (`act`). It is also refused if `sub` is the subject of
the access token, unless the token proves that a person is behind it (ADR 0017, section 4).

**Used once.** An approval is reserved while a call checks it, and used up when the change starts, whether SAP then
accepts it or not. If the call ends before that, for example because SAP couldn't be reached for the state, it can be
used again. The IDs are kept in memory until they expire. After a start, every approval that was issued before is
refused. The issuer's clock may be ahead, so one that was issued within the tolerance after the start
(`MCP_AUTH_CLOCK_TOLERANCE_SECONDS`) is refused as well.

That works for **one process**. A deployment with `grant` therefore runs one replica and replaces it with a pause: on
Kubernetes `replicas: 1` and `strategy: Recreate`. With a rolling update, the old and the new process would each accept
the same approval. The server can't see other replicas, so it says this at the start and in the runbook.

`grant` needs authenticated HTTP. On STDIO nobody signs in, so the server couldn't tell the caller from the approver, and
it doesn't start.

**What the issuer has to do.** The server believes whoever holds the key:

- Keep the key away from the program that runs the model.
- Show the person the plan that the server returned, and get it from the server. What an agent says about a change can
  be wrong or made up; only the digest binds it to what will happen.
- Sign only for a person who has signed in.
- Whether somebody may approve their own request is a rule of the issuer. The server knows who called, and not who asked.

### 6. The order of the checks

| Step | If it fails | Sent to SAP so far |
|---|---|---|
| 1. List of tools, profile, scopes, payload access, as today | as today | nothing |
| 2. There is an approval, or the client can be asked | `APPROVAL_REQUIRED` | nothing |
| 3. Signature, claims, request half of the digest, not used yet | `APPROVAL_INVALID` | nothing |
| 4. The person said yes (`confirm`) | `APPROVAL_DECLINED` | nothing |
| 5. The state is still the same, and the approval hasn't expired meanwhile | `PLAN_STALE`, `APPROVAL_INVALID` | reads |
| 6. `change_requested` is on record | `AUDIT_UNAVAILABLE` | reads |
| 7. The approval is used up and the tool runs | as today | the change |

Between steps 5 and 7 somebody else can still change the object. SAP documents a condition on the request (`If-Match`)
for some objects of API Management only. The gap lasts as long as the record and, if they are due, new tokens take. A
tool that sends back what it has read reads it once more in this gap, so it then sends that change along. The deployment
of an integration flow reads nothing there: the version and the content hash in its result are those of step 5 ([ADR
0024](0024-checking-and-handing-over.md)).

None of the four new codes is `retryable`: the same call never works later. The message says what is needed instead. Nor
is any other error once the approval is used up.

### 7. Records

The fields are additions to `agent-audit/v1`, as ADR 0017 allows:

- `change_requested` and `change_completed` get `approval`: the mode, the digest and the ID; with `grant` also
  `approver`, `issuer` and `ticket`. With `confirm` there is no `approver`, because nobody is proven.
- `approval_requested` is a new type, for a call that ended with a question to the user.
- A refused call is a `tool_call` as today, with the new error codes. Its outcome is `denied`, and for `PLAN_STALE`
  `error`, because the state was read. What an approval with a wrong signature claims isn't recorded.
- `server_started` gets the mode and the issuer.

The event `audit` in the log names the approver, the ID and the ticket as well, so they are on record without
`MCP_AUDIT_OUTPUT`. The approval itself is never logged.

### 8. Whether a deployment worked

`deploy` returns the ID of a task that no tool can read today. `sap_cpi_manage_designtime_artifact` gets the reading action
`deploy_status` with the parameter `taskId`. SAP's
[values](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/build-and-deploy-status-d8934e0.md)
are `DEPLOYING`, `SUCCESS`, `FAIL` and `FAIL_ON_LICENSE_ERROR`.

## What can go wrong

| Threat | Answer |
|---|---|
| Text in SAP makes an agent change something | With `grant` it lacks the signature. With `confirm` the person sees the question |
| An agent shows the person one change and sends another | The digest covers the arguments. The issuer shows the server's plan and not the agent's words (section 5) |
| An approval is stolen | It works for one client, one change, one state and once, and for 15 minutes at most |
| An approval for the test tenant is used in production | Tenant and address are in the digest, and the server is the `aud` |
| An access token is sent as an approval | Wrong `typ`, no digest |
| An approval is sent as an access token, where one issuer signs both | The sign-in refuses its `typ` |
| Two calls use the same approval at the same time | The first one reserves it |
| A restart makes the server forget what was used | Approvals from before the start are refused |
| Arguments fake a line in the question to the user | One line, in quotes, shortened |
| A text calms the person down and has no effect | Unused arguments are only named, and a file is shown as its hash |
| A tool does more than its arguments say | The plan and the question show the request |
| The issuer's keys can't be fetched | No approval is accepted, so nothing is changed. Reading goes on |

## Decisions for the owner

| Question | Recommended | Alternative |
|---|---|---|
| One hash or two halves? | Two (section 2) | One. `APPROVAL_INVALID` and `PLAN_STALE` then can't be told apart |
| What is the default? | `off` in 3.x. Whether 4.0 starts with `confirm` is decided with 4.0 | `off` for good |
| May a person approve what they asked for through their own client? | Yes, if the token proves that it is a person. A second pair of eyes is a rule of the issuer | No: `sub` must also differ from the person the client acts for |
| Does `grant` need `MCP_AUDIT_OUTPUT`? | No. The log has the approver, and `--check` points out that the audit stream is off | Yes, or the server doesn't start |

## Alternatives considered

- **Ask for destructive calls only.** A published message or a new API proxy can do as much harm as a deletion.
  An operator who wants less asks for less with `MCP_ALLOWED_TOOLS`.
- **A list of used approvals in a database or a file.** It would allow several replicas, and needs infrastructure that ADR
  0004 decided against.
- **Approval by a scope or a role.** It says who may change, and not that somebody agreed to this change.
- **A page of this server where people approve.** That needs a sign-in, a user interface and storage in a server that has
  none of them.
- **Trusting the answer of the client in every mode.** It is the client that has to be checked.

## Consequences

- With `off`, the only differences are one more tool and one more action.
- A change reads the state twice, once for the plan and once before it runs. For a flow that includes downloading its content.
- The service key of a deployment that changes something also needs the roles for reading what it changes. `--check` and
  the role tables show them.
- Planning and applying deployments have to use the same `MCP_TENANT` and the same address of SAP, and should run the
  same version of this server: the digest covers the arguments, and not the request that a version makes of them. The
  same goes for replicas with `confirm` while a new version rolls out: one can ask, and another make the change.
- **Not tried on a tenant**: whether SAP exports a saved flow twice with the same hash (ADR 0019). If it doesn't, every
  deployment with an approval ends with `PLAN_STALE`. That is safe, and useless. `scripts/verify-tenant.ts` finds out.
- **As long as SAP blocks the download of content, a deployment can't be planned or approved**
  ([ADR 0022](0022-reading-the-content-of-artifacts.md#what-a-tenant-has-shown)). The plan would have no hash of what gets
  deployed, so the server refuses it with `NOT_AVAILABLE` and the reason. Undeploying and all other changes work.
  Whether something else can stand for the content, such as the time of the last change, is open. It would be a
  weaker proof, so it needs a decision of its own.
- **Not known**: whether gateways pass on what a client puts into `_meta`. Without it, `grant` answers `APPROVAL_REQUIRED`.
