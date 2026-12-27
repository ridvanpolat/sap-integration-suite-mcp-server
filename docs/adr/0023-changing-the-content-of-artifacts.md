# ADR 0023 — Changing the content of artifacts

- Status: Accepted. Critical for security. Changed on 2026-12-27 after a review of the code: a plan shows the new text
  without masking anything in it (section 5), and sections 3, 4 and 6 are stricter
- Related: ADR 0003 (access levels), ADR 0011 (technical identity), ADR 0015 (published requests), ADR 0017 (audit
  records), ADR 0019 (content hash), ADR 0021 (approvals), ADR 0022 (reading content)

## Context

A development agent writes scripts and mappings. To be of use it has to bring them into an integration flow.

A script of Cloud Integration is code that runs in the customer's tenant. It sees every message that passes, can read
the credentials that are stored there, and can call any address. **Whoever can write a script and deploy the flow can
run code in that tenant.** An agent that does both alone needs only one convincing sentence in a text that it reads.

What SAP offers, from `specs/CloudIntegration/IntegrationContent.yaml` and its
[documentation](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/integration-content-d1679a8.md):

| Fact | Consequence |
|---|---|
| Integration flows and script collections have operations that add, replace or delete one file. Message mappings and value mappings don't | Only the first two are covered |
| These operations know nine types of files. The model of a flow (`.iflw`) isn't one of them. It can only be replaced together with everything else, as an archive | See "Decisions for the owner" |
| Messages are processed by what is deployed. A change of the saved artifact has no effect on them until somebody deploys it | The deployment is the moment that counts |
| SAP's editor saves a change as a [draft](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/versioning-of-artifacts-cb536a3.md), and earlier versions stay. Whether a change through the API does the same, SAP doesn't say | To be tried on a tenant, see "Consequences" |
| A person who edits an artifact locks it. SAP then refuses changes by others | The refusal is passed on. The server offers no way to break a lock |
| Replacing a file is answered with 202, "Update triggered" | The new content may not be readable right away |
| SAP documents no condition such as `If-Match` for these requests | The server compares before it writes. A small gap remains (section 4) |
| Script files of the second version of the script step can't be changed this way ("only support version v1") | SAP's refusal is passed on |
| A script collection is deployed by itself, and [flows of other packages can use it](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/consuming-a-script-collection-1b801fa.md) | See sections 1 and 6 |
| Of 543 files in SAP's [integration recipes](https://github.com/SAP/apibusinesshub-integration-recipes) 28 have a space or another special character in their name | See section 3 |

## Decision

### 1. Closed three times

The tool `sap_cpi_change_artifact_content` is offered only if all of this is set:

| Setting | Rule |
|---|---|
| `MCP_ALLOW_CONTENT_WRITES=true` | off by default |
| `MCP_WRITE_PACKAGES` | the IDs of the packages that may be changed, exact and without placeholders. Empty: the server doesn't start |
| `MCP_LANDSCAPE` | `dev` or `test`. With `prod`, or if it isn't set, the server doesn't start |

To which package an artifact belongs is read from SAP and not taken from the caller. The list of packages says what can
be changed, and not where it has an effect: a script collection in one of them can run in flows of any other.

`MCP_LANDSCAPE` is what the operator says about the tenant; the server can't check it. So give this deployment a service
key of its own, for the development tenant.

### 2. Six actions, each with one change

| Action | Access | What it does |
|---|---|---|
| `create` | write | An empty integration flow or script collection in one of the packages, which SAP offers without an archive |
| `add_resource` | write | A new file. If there is one of this name, the call is refused |
| `replace_resource` | destructive | The whole text of a file that exists. It becomes `write` once a tenant has shown that the last saved version keeps the old text |
| `delete_resource` | destructive | One file |
| `set_parameter` | write | The value of one externalized parameter |
| `save_version` | write | Saves the artifact as it is under a new version number |

Each call sends one request that changes something, so a plan (ADR 0021) shows all of it, and a failure leaves nothing
half done. Calls for the same artifact run one after the other, so the second of two at once finds the content that the
first has left, and a deployment waits as well (ADR 0024, section 3). That holds within one process.

### 3. What can be written

- Text of the types `groovy`, `js`, `xslt`, `xsd`, `wsdl`, `edmx`, `mmap` and `opmap`, up to 1 MB as SAP gets it, in
  UTF-8, and not empty. A script collection takes `groovy` and `js`. The type follows from the ending of the name, also
  for `gsh` and `xsl`.
- A file that exists is named by its path, as ADR 0022 lists it. The name of a new one has letters, digits, `.`, `_` and
  `-` only. SAP's operations don't take a folder, so a file whose name is there twice can't be changed.
- If the lines of a file end with CR LF, or it begins with a mark for its byte order, the new text gets the same. A
  model loses both when it reads a file, and then every line would differ.
- **No Java archives.** Nobody can read what they do.
- No characters that nobody sees, and none that turn the direction of a line. They make code look like something else
  ([Trojan Source](https://trojansource.codes/)). A file that has some already can keep as many of them, also in another
  place.
- **No text with the mark of this server's masking in it** (ADR 0022). An agent that reads a script with a password in
  it gets it masked. If it wrote that text back, the password would be gone and the flow broken. The error says what to
  do: a person moves the password to SAP's security material first. The same goes for the mark of a line that was cut. A
  line that is in the file as it is can stay, because somebody else has written the mark there.
- If the new text holds what looks like a secret, and the file didn't have that one, the plan and the result say so. The
  call isn't refused for that, because the rule also finds harmless places.
- If a file is longer than what one call of the reading tool returns, and the new text has fewer lines, they say that as
  well. Somebody could have read one part of it and written that back.
- No parameter whose name or value speaks of a secret. SAP shows it to everybody who can look at the flow, and the value
  would have been in the context of a model. A value isn't replaced either if it holds something that is masked when it
  is read, because nobody would know what is lost. A new value can't have the marks of this server. The rules are those
  for reading a flow (ADR 0019), which rather mask too much: `tokenLifetime` counts as a secret, and so does the query
  of every address. The error says which of them it was.

### 4. Nobody overwrites what they haven't seen

Every action except `create` needs `expectedContentHash`: the content hash that the caller got when it read the
artifact. The server downloads the artifact, computes the hash and compares. If it is another one, nothing is sent and
the error is `CONTENT_CHANGED`: read again, and decide again.

Between the comparison and SAP's change lies one request, and what somebody else saves in this moment isn't noticed
before. Because SAP's operations change a single file, only that file could be lost. After the change the server reads
the content once more. The result has the new hash, for the next change, and **the list of all files that are different
now**. If there are more than the caller named, somebody else was at work, or SAP itself.

**If SAP doesn't show the change yet**, the result says so and has no new hash. Whoever reads the artifact in the
meantime gets the old content with its old hash, and could overwrite the change without knowing of it. So for two
minutes this server changes nothing on top of that content and answers `CONTENT_CHANGED`. Once SAP shows a
later one of its changes, the two minutes are over. It knows only of its own changes, and only until it is restarted.

After `set_parameter` the server also looks at SAP's list of parameters if the content is the same as before. If the new
value is there, the change is made, and the result says that the hash doesn't cover it.

If SAP's answer leaves open whether the change was made, such as a time-out or the status 500, the error says so and
tells the caller to read the artifact before it goes on. If the content is as before then, the two minutes apply as
well, because SAP could still show the change. After `save_version`, which changes no file but the manifest, only a
deployment waits (ADR 0024).

### 5. Approvals

A change of content is a change like any other. With `MCP_APPROVAL=confirm` or `grant` each one needs an approval, and
the state in the digest is the content hash.

A size and a hash tell a person nothing about a script. So for these actions the plan shows the **difference, line by
line**, between the file as it is and as it would be. Characters that nobody sees are written as their number.

**The new text is shown as it was sent, also if something in it looks like a secret.** It comes from the caller, so
nothing is given away, and a mark could hide code from the person who decides. Only in the lines that go, secrets are
masked by the rules of ADR 0022, because the plan returns to the caller, who gets to see no more than when it reads the
file. A note says so if something is masked.

A difference of more than 200 KB can't be approved, and neither can a file with so many lines that comparing them would
hold up the server. There is no plan either for a difference that is longer than `MCP_MAX_RESULT_BYTES` allows. So with
`grant` a person can see all of what they approve.

**With `confirm` a person can see less.** A question should be short, so it has the first 40 lines, 300 characters of
each, and says how much follows. Whoever says yes to a longer change hasn't seen all of it there. For such changes
`grant` is the better choice, or a look at the plan first.

A deployment that only plans (`MCP_TOOL_PROFILE=read-only`) needs the three settings of section 1 as well, with the same
packages.

### 6. Who writes doesn't deploy alone

The server doesn't start if the same deployment offers content changes and the action `deploy`, and `MCP_APPROVAL` is
`off`. There are three ways out:

| Way | Meant for |
|---|---|
| Leave `deploy` out with `MCP_ALLOWED_TOOLS` | An agent that prepares, and people who deploy in SAP |
| `MCP_APPROVAL=confirm` or `grant` | Every change and every deployment is approved by a person |
| Two deployments for the tenant: one changes content without approvals and can't deploy, the other deploys with `grant` | An agent that edits freely, and a person who sees the result before it runs |

For the third way the plan of a deployment has to tell the person what they approve. It already has the content hash. It
gets the list of the files that differ from the version that runs, as far as SAP still hands that version out. SAP names
that version by its number only. A flow can be changed and deployed without a new one, so the list can miss something.
**So the plan never says that nothing differs.** If the content is the same, or the archive that SAP sends for the
version names another one, it says that nobody can tell.

**SAP can keep this rule as well.** In the first and the third way the service key of the deployment that writes doesn't
need the role `WorkspaceArtifactsDeploy`. Without it SAP refuses a deployment, whatever this server does. `validate`
(ADR 0024) needs the same role and isn't available there.

This server deploys integration flows only. A script collection that was changed here is deployed by a person in SAP.

**Three tools can already change what runs, without a deployment:**

- `sap_eic_manage_partner_directory` writes values that flows on an edge runtime read while they run. One of them can be
  the style sheet of a mapping ([SAP's
  description](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/dynamically-reading-xslt-mappings-from-the-partner-directory-66a551a.md)).
- `sap_oc_manage_formula` writes formulas of Open Connectors, whose steps can hold JavaScript, and starts them.
- `sap_oc_manage_vdr` writes transformations of objects (`create_transformation`). They can have a script of the type
  `application/javascript` (`vdrTransformationScript` in `specs/OpenConnectors/SAPOpenConnectorsPlatformAPI.yaml`).

With an approval mode, all three need an approval. Without one, a deployment that changes content should offer none of
them. The runbook gets a list for `MCP_ALLOWED_TOOLS` that fits such a deployment, and `--check` names each of these
tools that is offered.

### 7. Records

`change_requested` and `change_completed` (ADR 0017) name the artifact, the file or the parameter, and the content hash
before the change. The second one also has what the server learns on the way: the package, the hash after the change,
and the size and SHA-256 of the text that was sent. The text itself isn't recorded. In SAP the author of a change is the
technical user of the service key (ADR 0011), so the record of this server is the only place that names the person.

The name of a file or a parameter that has a space in it is `null` in a record, like every value that isn't one word
(ADR 0017, section 5). The log event `audit` of the same call has it.

## What can go wrong

| Threat | Answer |
|---|---|
| A text in SAP talks an agent into planting code | It can't deploy alone (6), and only in the named packages (1) |
| The code is hidden in what a person approves | The new text is shown as it was sent, without a mark in it. Invisible characters, archives and what is too long to be shown are refused (3, 5) |
| The agent changes a flow that somebody is working on | The content hash (4) and SAP's lock |
| The agent names a package that is allowed, and an artifact in another one | The package is read from SAP (1) |
| The agent breaks a script by writing a masked text back | Refused (3) |
| Two changes come so close together that SAP doesn't show the first one yet | The second one is refused for two minutes (4) |
| Content that was written here reaches production with a transport | Not in the hands of this server. The review before the transport stays necessary, and the record says which files an agent wrote |
| Another tool of the same deployment changes what runs | Leave it out, or use an approval mode (6) |
| Somebody runs this deployment with a service key for production | The server can't notice it (1) |

## Decisions for the owner

| Question | Recommended | Alternative |
|---|---|---|
| May one deployment write and deploy without a person? | No, it doesn't start (section 6) | A warning at the start. An agent could then write, deploy and test alone on a development tenant |
| What if `MCP_LANDSCAPE` isn't set? | Refuse to start | Only `prod` is refused |
| May an agent change the model of a flow? | Not in 3.6. Nobody can review 30 to 500 KB of XML, and a changed channel can send data elsewhere | An action that replaces the whole artifact by an archive. Without it an agent can't build a flow from nothing: a new flow is empty, and a person draws the steps |
| Is `replace_resource` a `write` or `destructive`? | `write`, like every update (ADR 0003), if a tenant confirms that the last saved version keeps the old text. If it doesn't, `destructive` | `destructive` in any case, because a draft that was never saved as a version is lost |

## Alternatives considered

- **Several changes in one call.** One approval for all of them would be convenient. SAP has no transaction for them, so
  a failure in the middle would leave a part, and a plan would have to show several requests.
- **Download, change and upload the whole archive.** One request, all or nothing. But it sends back everything that the
  caller hasn't named, the model included, and overwrites what somebody else has saved meanwhile.
- **An approval only for destructive calls.** It would make edits free and deployments not. ADR 0021 decided against it
  for good reasons, and two deployments do the same without a new rule.
- **Check scripts for dangerous calls.** A list of forbidden words is easy to get around and would promise a safety that
  it doesn't give.

## Consequences

- A deployment that develops needs more roles at SAP: `WorkspacePackagesEdit`, and `WorkspacePackagesConfigure` for
  parameters.
- A change sends about four requests to SAP: the artifact, its content, the change, and the content again. With an
  approval, the plan and the check right before the change read the first two as well.
- Two processes with the same packages don't know of each other's changes (section 4), and SAP's operations have no
  condition. One deployment for changes is enough for a tenant.
- Artifacts of packages that can only be configured can't be changed here, their parameters included. SAP doesn't let
  anybody download their content, so there is nothing to compare.
- **Not confirmed on a tenant**, and to be tried there before the code is released:
  - that two downloads of an unchanged artifact have the same content hash (ADR 0019). If not, every change is refused,
    which is safe and useless;
  - whether a change through the API becomes a draft, so that the last saved version keeps the old text;
  - how long after the 202 the new content can be read;
  - whether the archive has a changed parameter, and whether a new version changes the manifest;
  - what SAP answers for a locked artifact;
  - in which folder of its archive a script collection keeps the scripts.

  `scripts/verify-tenant.ts` only reads. It answers the first and the last, and compares the parameters in SAP's list
  with those in the archive. The others take a change.
