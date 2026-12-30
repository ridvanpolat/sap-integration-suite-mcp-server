# SAP's API Policy and this server

SAP limits how software may call its APIs. This page lists the rules, says what the server does about
each one, and what is left to you, the operator.

It is this project's reading of SAP's texts. SAP has not reviewed it and it is no legal advice: your
agreement with SAP decides. Read on 2026-12-24:

- [SAP API Policy v.4.2026a](https://help.sap.com/doc/sap-api-policy/latest/en-US/API_Policy_latest.pdf),
  part of SAP's product documentation. Section numbers below refer to it.
- [API Policy FAQ, version 1.3, June 2026](https://d.dam.sap.com/x/UL9AiqH/SAP_API_Policy_FAQ_v1.3_June.pdf),
  published by SAP "for informational purposes only". It is not part of your contract.

## 1. The rules

| SAP's rule | What the server does | What stays with you |
|---|---|---|
| **Published APIs only** (1.1, 1.2): listed on the SAP Business Accelerator Hub or named in SAP's product documentation. Blogs and forum posts don't make an API published (FAQ 23) | A test compares every request of every tool with SAP's API definitions before each release. Three requests and one query option that SAP names elsewhere are listed with a link. A request to any other service is refused with `NOT_AVAILABLE` before it is sent ([ADR 0015](adr/0015-published-requests-only.md)) | SAP asks you to verify each endpoint you use. [`specs/`](../specs) and the [exceptions](../tests/conformance/exceptions.ts) are the evidence. Check again when SAP changes its APIs |
| **Documented use only** (1.1, 2.2.1): nothing SAP's documentation doesn't describe, no competitive analysis | The tools read, monitor and manage integration content, which is what SAP documents these APIs for | The purpose of your deployment |
| **SAP's limits for each API** (2.1): rates, quotas, conditions for bulk reads | Limits its request rate per SAP service, waits when SAP answers 429, and returns at most `SAP_MAX_RESULTS` entries per call | Set the rate from SAP's figures ([section 2](#2-saps-rate-limits)) |
| **No risk to performance, stability or security** (2.2.1) | Caps parallel requests, response sizes and waiting times, stops calling a service that keeps failing, never repeats a change on its own, and masks secrets ([ADR 0005](adr/0005-upstream-resilience.md)) | Service keys with few roles, and the read-only profile for agents that only look |
| **AI systems only through architectures SAP endorses** (2.2.2 a) | Authenticates, authorises and records every HTTP call, and can run behind SAP's MCP Gateway. It can't make your architecture an endorsed one | The route ([section 3](#3-agents-which-route)) |
| **No scraping, no systematic or large-scale extraction** (2.2.2 b) | Returns small pages by default, and keeps the export tool and the list of all messages off | How much is read, and why ([section 4](#4-reading-in-bulk-and-the-export-tool)) |
| **No way round SAP's controls** (3), for example through a proxy, a gateway or impersonation | Calls SAP with the service key you configured, so the roles of that key are the limit. It doesn't pose as another product | Don't add replicas, service keys or tenants to get past a limit |

**One API needs a look on Cloud Foundry.** `sap_cpi_get_inbound_access_log` reads SAP's Log Files API.
The Hub lists it without naming an environment, and SAP's documentation describes it
[for Neo only](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ci/Development/log-files-neo-environment-93bc372.md).
For Cloud Foundry SAP documents a page of the monitor instead, in the data centers where its Cloud
Logging Service is enabled ([SAP](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/access-logs-c1649cd.md)).
On 2026-12-30 the API answered on a test tenant on Cloud Foundry. That it works there doesn't make it documented for
Cloud Foundry, so if your agents use this tool there, put it into your question to SAP
([section 3](#3-agents-which-route)).

**SAP blocks the download of integration content at present.** The same tenant refused every download of an artifact and
named security restrictions as the reason
([ADR 0022](adr/0022-reading-the-content-of-artifacts.md#what-a-tenant-has-shown)). That is one of the controls that the
last rule of the table is about: the server says so and takes no other way to the same content. SAP Note 3869706 tells
your SAP users how to ask for temporary access.

SAP may monitor API use, and throttle or suspend it (3). To explain your use you need the audit and
request records of this server ([operations.md, section 5](operations.md#5-logs)).

## 2. SAP's rate limits

For Cloud Integration SAP publishes these limits, in requests per second
([Rate Limits on SAP Cloud Integration](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/60-Security/rate-limits-on-sap-cloud-integration-4cac4a4.md)):

| API | Per tenant | Per user |
|---|---|---|
| Number ranges | 10 | 5 |
| Design-time artifacts | 15 | 10 |
| Security content | 12 | 10 |
| Partner directory, each entity | 50 | 25 |
| Runtime artifacts | 120 | 50 |
| Message processing logs | 1,000 | 100 |

All calls of a deployment come from the one user of its service key, so the right-hand column counts.
The limit per tenant is shared with everything else that calls the tenant.

The server has one rate per SAP service and doesn't tell these APIs apart. Its defaults, 600 requests
a minute after a burst of 50, allow up to 60 requests in one second. **That is more than SAP allows
for every API above except the message logs.** To stay inside all of them but number ranges:

```bash
SAP_RATE_LIMIT_PER_MINUTE=300
SAP_RATE_LIMIT_BURST=5
```

This sends at most 10 requests in any second. Each replica has its own budget, so divide both numbers
by the number of replicas. For the other SAP services, look for limits in the product documentation.

### A deployment that only watches messages

`sap_cpi_get_process_health`, `sap_cpi_summarize_failures`, `sap_cpi_find_messages_by_business_key` and
`sap_cpi_list_ended_messages` call two of these APIs and nothing else:

| API | What for |
|---|---|
| Message processing logs | Messages, their error texts and custom header properties. Also whether External Logging is active, about every ten minutes: SAP's table doesn't name this request, but it belongs to the same [API definition](../specs/CloudIntegration/MessageProcessingLogs.yaml) |
| Runtime artifacts | The deployment in a health report: one request, and a second one for the error of a flow that is deployed and not started |

If [`MCP_ALLOWED_TOOLS`](operations.md#offering-only-some-tools) names only these tools, the rate can be higher:

```bash
SAP_RATE_LIMIT_PER_MINUTE=1200
SAP_RATE_LIMIT_BURST=20
```

This sends at most 40 requests in any second. SAP allows one user more than that for each of the two APIs, 50
for runtime artifacts and 100 for message logs. `sap_cpi_manage_runtime_artifact:list` reads runtime artifacts, so it
can be among the tools as well. Divide both numbers by the number of replicas here too, and leave room for other
programs that use the same service key. How many requests a call sends is in the
[tool reference](tools.md#sap_cpi_get_process_health).

**A first load of 30 days** with `sap_cpi_list_ended_messages`, for a program that
[keeps message headers](#a-program-that-keeps-message-headers), calls the API for message processing logs alone. So a
program may send up to 100 requests in a second as one user by SAP's table, and everything that calls the tenant 1,000
together. It needs far fewer:

- **Without custom headers** one request brings up to 1,000 messages, so a million messages take a little more than 1,000
  requests. The rate above is enough, and so is the default.
- **With custom headers** (`headerNames`) each message takes one more request, because SAP gives them for one message at a
  time. 100,000 messages take about 100,000 requests: nearly three hours at the default rate, and an hour and a half at
  the rate above. So decide first whether the old messages need them. A program can load the last 30 days without
  them, and ask for them from then on.
- An error text takes one more request, and at most 50 on a page can be asked for.
- The pages come one after the other, because each needs the cursor of the page before. Custom headers and error texts
  of a page are read five at a time. SAP's page names no limit for a day, and none for the number of messages.

## 3. Agents: which route

AI systems that "plan, select, or execute sequences of API calls" may use SAP's APIs only through
architectures SAP endorses (2.2.2). The FAQ names three (question 35): the MCP Gateway of SAP
Integration Suite, SAP's own MCP servers in Joule Studio, and the Agent2Agent protocol. About servers
like this one it says two things:

- You "may use third-party or custom MCP servers to connect to SAP APIs, provided all use complies
  with the agreement, the Documentation and in particular the SAP API Policy". That includes
  authentication and authorisation on every connection and SAP's rate limits. You are fully
  responsible for such a server, and SAP gives no support for it (question 56).
- For external agents that work on enterprise business processes, SAP endorses its MCP Gateway
  "rather than direct community-built or customer-operated MCP servers" (question 39).

The server works on both routes:

| Route | When |
|---|---|
| **Behind SAP's MCP Gateway** | First choice if your plan of SAP Integration Suite includes it: agents then use an entry point that SAP endorses. Set-up in [gateways.md, section 4](gateways.md#4-mcp-gateway-of-sap-integration-suite) |
| **Direct, or behind another gateway** | Possible under the conditions of question 56. Ask your SAP contact, and have the answer in writing before you go into production |

A script or workflow that runs fixed steps without a model is not what 2.2.2 (a) is about; the FAQ says so for
rule-based RPA tools (question 40). Every other rule applies to it, 2.2.2 (b) as well: the FAQ names it for data
extraction tools (question 55).

## 4. Reading in bulk and the export tool

The policy forbids "scraping, harvesting, or systematic and/or large-scale data extraction or
replication" outside the ways SAP provides for it (2.2.2). It names no number. The FAQ separates APIs
"designed for bounded operational integration" from those "designed for bulk data movement" (question
38), and asks what an extraction is for, whether it recurs, and how large it is (question 55). The APIs
this server calls are of the first kind.

`sap_export_get` returns whole answers with a link to the next page, so that a pipeline can follow a
collection to its end. It is off unless `MCP_ENABLE_EXPORT_TOOL=true`. Our reading of its uses:

| Use | Reading |
|---|---|
| One artifact, or those of a few packages, for a review, a comparison or a test before deployment | bounded |
| The logs of one message, one integration flow or one incident | bounded |
| Following `nextLink` to the end of a collection for the whole tenant | large-scale extraction |
| A scheduled copy of message logs, stores or artifacts into another system | systematic extraction or replication, however small each run is |
| Message bodies, attachments or stored entries in large numbers | the same, and business data leaves SAP |

The other tools can be used that way too: an agent that pages through every message log extracts data,
50 entries at a time.

The server can't tell a review from a copy. `SAP_EXPORT_MAX_BYTES` limits one answer and the rate limit
its speed, but nothing adds up the total.

### A program that keeps message headers

SAP keeps monitoring data for
[30 days by default](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/archiving-data-bc71f88.md).
`sap_cpi_list_ended_messages` lists the headers of every message that ended in a time span, so a program that calls it
regularly can keep them for longer. It is off unless `MCP_ENABLE_MESSAGE_LIST=true`
([ADR 0026](adr/0026-listing-ended-messages.md)).

Section 2.2.2 of the policy says about such reading, in full:

> Except through and within the limits of SAP-endorsed architectures, data services, or service-specific pathways
> expressly identified and intended for such purposes, SAP prohibits API use for: (a) interaction or integration with
> (semi-) autonomous or generative AI systems that plan, select, or execute sequences of API calls, and (b) scraping,
> harvesting, or systematic and/or large-scale data extraction or replication.

What this text says, and what it doesn't:

- (b) covers extraction or replication that is systematic **or** large-scale. One of the two is enough.
- It doesn't define "systematic", "large-scale", "extraction" or "replication", and it names no number, no interval and
  no kind of data. It doesn't mention message logs or monitoring data.
- The exception is for ways that SAP has expressly identified for the purpose. For message logs, SAP documents
  [two of its own](#saps-own-ways).
- The FAQ adds what a customer should look at (question 55): the documented business purpose, whether the extraction
  happens once or again and again, and "the volume, frequency, and scope of the data being accessed". It sends whoever
  is uncertain to their SAP contact.

Whether a program that reads the headers of all messages every hour, and those of 30 days once, falls under (b), is
something that neither text says. The table above has our own, careful reading. Ask your SAP contact, and name the
purpose, the number of messages and the interval.

### SAP's own ways

**[Archiving Data](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/archiving-data-bc71f88.md)**
stores message processing logs in a content management system of yours that supports CMIS 1.1, with the payloads and
attachments that you choose. Whether a tenant has it depends on the service plan.

**[External Logging](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/external-logging-ad719c1.md)**
sends message processing logs to a system of yours: to Splunk, as JSON to any HTTP address, or to a receiver for
OpenTelemetry. SAP names "the consolidation of logs of multiple tenants" and "long-term archiving" as uses. The page
describes it for Cloud Foundry, and doesn't mention logs from before it was turned on, so don't count on it for a first
load. This server has no receiver for it ([why](adr/0026-listing-ended-messages.md#7-no-receiver-for-external-logging)).

*Is it set per integration flow?* Yes, with a default for the whole tenant. SAP's page says:

> The optional parameter `defaultLogLevel` specifies the external logging level applied to existing and newly deployed
> integration flows. If this parameter is omitted or is *NONE*, then external logging doesn't take place, unless
> explicitly activated for a specific integration flow.

An integration flow that is undeployed loses its level: "You've to reconfigure the external logging level after
redeployment of the integration flow."

*Is a message that is logged externally also in the tenant's own log*, which this server reads? The page doesn't say so
in as many words. It says:

> The MPLs are sent to the the configured external system. The MPLs sent to the external destination aren't stored in an
> SAP database, and SAP can't access them. Internal and external log levels can be set independently.

Taken alone, the second sentence can mean no. SAP's page on
[log levels](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/setting-log-levels-4e6d3fc.md)
describes two settings of an integration flow that work side by side. The internal one "refers to the setting that is
applicable to the monitoring data accessible through the SAP Integration Suite user interface and the public OData API",
the external one "to the log level selected for sending logging information to an external logging system", and somebody
can be "using both logging options". So we read it like this: the tenant's own log follows the internal level, whatever
the external one is. That is our reading, and it hasn't been tested.

## 5. What you have to settle

Before production use:

1. **Route.** Behind SAP's MCP Gateway, or direct with SAP's answer in writing (section 3).
2. **Purpose.** What the deployment is for, in a sentence, checked against SAP's documentation.
3. **Callers.** Authentication on, the client allowlist set, scopes per caller, and
   `MCP_TOOL_PROFILE=read-only` where agents only look.
4. **Roles at SAP.** A service key with no more roles than the tools in use need.
5. **Rate.** The values of section 2, divided by the number of replicas.
6. **Bulk reads.** The export tool and the list of all messages stay off, or their use is written down with
   purpose, scope and frequency (section 4).
7. **Evidence.** The audit and request records are collected and kept as long as you need them.
8. **Changes.** Someone reads SAP's release notes and new versions of the policy, and tests updates of
   this server before they go live.
