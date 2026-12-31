# ADR 0024 — Checking an artifact, and what a deployment leaves behind

- Status: Accepted. Critical for security. Changed on 2026-12-27 and 2026-12-31, while the code was written and after its
  reviews. Both checks are stricter with SAP's words, and a result of the guidelines says when it is of another version
  than the saved one (section 1). There are three paths instead of two (section 2). A deployment can be compared with
  what the caller has read, goes on without what SAP doesn't show, and names no version of the check (section 3). *What a
  tenant has shown* added on 2026-12-30. Changed after release 4.4.0: a deployment of a version that SAP doesn't have
  isn't sent (section 3)
- Related: ADR 0003 (access levels), ADR 0005 (resilience), ADR 0015 (published requests), ADR 0016 (structured
  results), ADR 0019 (content hash), ADR 0021 (approvals), ADR 0022 (reading content), ADR 0023 (changing content)

## Context

Before somebody deploys an integration flow they want to know two things: whether SAP can build it, and whether it
follows the rules of the company. After the deployment, whoever registers the change wants to know exactly what was
deployed. SAP has an answer to the first two, and this server has most of the third.

What SAP offers, from `specs/CloudIntegration/IntegrationContent.yaml` and its documentation:

| Fact | Consequence |
|---|---|
| `ValidateIntegrationDesigntimeArtifact` answers 202 with a text: "Check execution result: Passed or Failed", and details of the errors | The form of the text isn't described. It has to be read with care |
| `ExecuteIntegrationDesigntimeArtifactsGuidelines` checks a flow against the [design guidelines](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/IntegrationSettings/design-guidelines-4d1c84f.md) that an administrator has activated. If none is active, SAP answers 500 with a text that says so | That is no failure of SAP, and must not look like one |
| The result of such a check is stored with the artifact. It has the status, the time, the version, and one entry for each guideline: name, category, severity, whether it applies, whether it is met, whether somebody skipped it and why, and which steps break it | |
| Script collections have the same guideline operations, and no validation | |
| A guideline can be skipped through the API, with a reason | See section 1 |
| "The design guidelines don't disrupt the execution of the existing and new artifact" | A guideline that isn't met doesn't stop a deployment |
| These checks are `POST` requests. For the validation SAP asks for the permission to deploy | See section 2 |

## Decision

### 1. One tool with three actions

`sap_cpi_check_artifact`:

| Action | Returns |
|---|---|
| `validate` | `passed`, `failed` or `unknown`, and SAP's text. For integration flows |
| `check_guidelines` | Starts the check, and says how to get the result, with the ID of the check if SAP's answer has one. `unknown` if that answer has other words instead. For integration flows and script collections |
| `guideline_results` | The latest result, or the one named by `executionId`: status, time and version, how many guidelines are met, not met or skipped, by severity, and the entries that aren't met |

`validate` answers `passed` only if SAP's text says that and nothing else. Whatever comes with it could speak against
it, in words that nobody has seen yet. Everything else is `failed` or `unknown`, never a guess. SAP's texts stand in
`untrusted` (ADR 0016), with secrets masked, also in a line of a script that SAP quotes, and in an error.

A result of the guidelines is of one version. If the call names none, `guideline_results` compares it with the version
that is saved now, and says so if they differ. The call can do without that read (ADR 0005), and a note says if it
failed. SAP can keep the number when the content changes, so the same number is no proof.

**The server offers no way to skip a guideline.** SAP asks for a reason and a consent there, which is for a person to
give.

### 2. A check is no change

None of the three changes an artifact, so they have the access level `read` and need no approval, although two of them
are `POST` requests. The client that calls SAP lets a reading tool send `GET` only (ADR 0017, section 3). For the three
paths behind them (one for the validation, and one for each kind of artifact with guidelines) it makes an exception. The
tool declares them, and tests pin the list and compare it with SAP's definitions. No other request gets through.

`check_guidelines` leaves its result with the artifact, as if somebody had pressed the button in SAP's editor. An
operator who doesn't want that leaves the action out with `MCP_ALLOWED_TOOLS`.

### 3. A deployment says what it deployed

`deploy` answers with the ID of a task and nothing else, so a program has to put the rest together by itself, and can
get it wrong. Its result gets everything that the registration of a change needs:

| Field | Meaning |
|---|---|
| `source` | customer, tenant and landscape, as in every structured result |
| `item.untrusted.artifact_id`, `item.untrusted.version` | the artifact, and the number that SAP has for the version, also when the call says `active` |
| `item.content_hash` | `content-hash/v1` of what was saved when the deployment started |
| `item.task_id` | the ID that `deploy_status` takes, if it has the form of one |
| `item.guidelines` | status and time of the latest guideline check, if there is one for this version |

`sap_cpi_manage_designtime_artifact` declares an output schema for that. Its text keeps SAP's answer, as programs read
it today, and gets a note after it with the same facts, because some clients pass on only one of the two forms (ADR
0016).

`deploy_status` returns the same task ID with its status, so the two results together show what was deployed and whether
it worked. `SUCCESS` doesn't mean that the flow has started, so there is a note then that says where to see that.

The version and the hash are read right before the request to SAP. The check is read afterwards. So a deployment sends
three requests more, or up to four besides if SAP sends a long list of checks in parts. One more asks for the current
version if SAP doesn't show the one that the call names.

**With an approval, the version and the hash are those that were compared for it** (ADR 0021, section 6, step 5).
Another look would be no safer: it leaves more time for somebody to save the artifact, and if SAP fails at that point,
the approval is used up for nothing.

**What SAP shows right before the deployment is compared**, and if it is something else, nothing is deployed:

| Compared with | Answer |
|---|---|
| the version and the content that a person or an issuer has approved (ADR 0021) | `PLAN_STALE`, also if the flow is there only since then or not any more |
| `expectedContentHash`, a new optional argument: the `content_hash` that the caller has read | `CONTENT_CHANGED`, or `NOT_AVAILABLE` if SAP doesn't show the content |

That is a comparison and no guarantee. Between it and the deployment somebody else can still save the artifact, and SAP
takes no condition with the request. If the manifest in SAP's archive names another version than SAP's list, the result
has no hash, because it isn't known which of the two gets deployed. If the list has another number than the call, a note
says so. The plan and the question to a person name both doubts too. With an approval, that archive has to be the
approved one all the same.

This server changes no content yet. Once it does (ADR 0023), a deployment also has to wait for a change of the same flow
that is being made, or that SAP doesn't show yet. That belongs to the code of ADR 0023.

**None of the three reads may stop a deployment that worked without it before.** Each is sent once and gives way to
other requests, and when it fails, the circuit breaker doesn't count that (ADR 0005). The two before the deployment get
ten seconds together, with every wait, and the one after it gets ten of its own. `basis` says what isn't known and why,
and the hash is `null` then, for example for configure-only packages or while SAP blocks the download (ADR 0022). Two
things remain: if SAP answers one of them with 429, the pause that it asks for holds the deployment back
as well, and they count for this server's own limit of requests to SAP. The plan of a deployment reads the latest check
in the same way, and has a note if that isn't known.

**A version that SAP doesn't have isn't sent.** SAP deploys the current version only: its definition takes a number "for
retrieving the current version", and an earlier one is restored in the
[version history](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/versioning-of-artifacts-cb536a3.md)
of its editor. A test tenant answered another number with 500 and no reason, and the error had to leave open whether the
deployment had started. So if SAP's list answers 404 to the number, the current version is read as well. If that has a
number, the call ends with `NOT_AVAILABLE` and names it. By SAP's definition there is no such deployment, so the rule
above still holds.

Everything that proves less goes to SAP as before: an artifact that the list doesn't have at all, a read that is refused
or fails, a version of which SAP has the entry in the list and not the archive, or the archive and not the entry, and a
current version without a number, as a draft can be. Nobody has tried what SAP does then with the number of the last
saved version.

A plan needs more. While SAP doesn't say which version it has in place of the one that isn't there, nobody knows whether
there is such an integration flow. So there is no plan then (ADR 0021).

**With `expectedContentHash`, the content is needed.** The version and the content are read like everything else then:
again after a failure, and for as long as `SAP_TIMEOUT_MS` allows. If SAP can't show them just now, the call ends with
that error.

If SAP's answer to the deployment is an error that leaves open whether it has started, the error says so, with the
version and the hash. In the structured form that is `advice`, apart from SAP's words (ADR 0016).

## What a tenant has shown

On 2026-12-30 and 2026-12-31 the tools ran against a test tenant on Cloud Foundry, with integration flows and script
collections that were made for it and deleted afterwards.

- **Validation**: SAP answered 202 with "Check execution result: Passed", so the outcome was `passed`. For a flow whose
  script was missing, the text was "Check execution result: Failed" with a list of the errors as JSON, and the outcome
  was `failed`.
- **Design guidelines**: SAP accepted the check with 200 and 32 hexadecimal digits. The result was there a second later,
  and those digits are its ID, for a flow and for a script collection. Its status was `FAIL` for the flow and `PASS` for
  the script collection, the tool knew the words of every guideline, and `ArtifactVersion` was the number of the saved
  version.
- **Deployment**: SAP accepted it with 202 and a text of eight characters: five letters, a dot and two digits. That is
  the ID of the task, although it looks different from the one in SAP's example. `deploy_status` answered `DEPLOYING`
  with it, and `SUCCESS` after 6.5 seconds. The result of a second deployment had that ID, the number of the version
  and the status of the latest guideline check.
- **`SUCCESS` isn't the start**: after the first deployment, `sap_cpi_manage_runtime_artifact` with `get_status` still
  said `STARTING` two minutes later, when the flow was undeployed. After the second, it said `STARTED` right away.
- **Content hash**: SAP blocks the download (ADR 0022), so there was none, and the deployment went on. While the block
  lasts, a deployment with `expectedContentHash` ends with `NOT_AVAILABLE`, and none can be approved (ADR 0021).
- **The number of a version isn't its content**: after a script had been replaced through SAP's API, SAP still named the
  last saved version, and only the time of the change was another one. So without a hash the number doesn't say for sure
  what was deployed.
- **SAP has the current version of an artifact only** (ADR 0022). It refused the deployment of a number that the flow
  had never had with status 500 and "No message available.", and nothing ran afterwards. That answer doesn't give the
  reason, so the error of the tool said that the deployment may have started all the same. The plan of that deployment
  named the block of the download and not the version. That is why such a number isn't sent any more (section 3). In a
  trial of that, the deployment and its plan ended after three requests each, which only read. The error named the
  current version, and nothing ran. Whether SAP would deploy an earlier version that was once saved hasn't been tried.

## Decisions for the owner

| Question | Recommended | Alternative |
|---|---|---|
| Which access level do the checks have? | `read` (section 2) | `write`. Then a deployment that only reads can't run them, and with approvals a person has to agree to each check |
| Does a deployment wait for a validation that passed? | No. The caller decides, and the plan of a deployment shows the latest guideline check | Yes, with a setting. It would be a rule of the server for something that SAP allows |

## Alternatives considered

- **Actions of `sap_cpi_manage_designtime_artifact`.** That tool has five actions already, and its annotation says that
  it can destroy. A client that asks its user before such tools would then ask before a check.
- **Run the guidelines and wait for the result in one call.** Nobody knows how long that takes, and SAP doesn't say.
- **Put the guideline result into the plan as a condition.** Useful for some, and a rule that only the issuer of an
  approval can know. The plan shows it, and the issuer decides.

## Consequences

- One tool more in `tools/list`, and an output schema for `sap_cpi_manage_designtime_artifact`. Its other actions then
  have a structured form as well, with SAP's rows in `untrusted`. A client that gives its model only this form shows it
  in place of the text.
- The service key needs `WorkspaceArtifactsDeploy` for `validate`, and without it SAP refuses. `--check` can't find that
  out without a deployment, so it names the role under `notChecked`.
- With an approval, a deployment and its plan together send 11 requests instead of 9.
- **Not confirmed on a tenant**: which role the guideline operations need. SAP's list of permissions doesn't name one.
  `scripts/verify-tenant.ts` shows which words the results have that are there already, and starts no check.
