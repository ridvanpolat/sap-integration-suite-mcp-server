# Identity providers and gateways

How to put the Streamable HTTP endpoint behind Microsoft Entra ID, Azure API Management or the MCP
Gateway of SAP Integration Suite. General settings are in the
[operations runbook](operations.md); the design is in
[ADR 0002](adr/0002-inbound-authentication-http.md).

**What was tested.** The server's behaviour described here is covered by its test suite with a
local test issuer and a stubbed SAP. Nothing on this page was run against a Microsoft Entra tenant,
an Azure API Management instance or an SAP MCP Gateway. Statements about those products come from
their documentation, read on 2026-12-19, and are marked where they could not be confirmed.

## 1. What the server offers a gateway

| Topic | Server behaviour |
|---|---|
| Endpoint | `POST`, `GET`, `DELETE /mcp` (Streamable HTTP). Plain HTTP: terminate TLS in front |
| MCP revisions | 2026-07-28, and 2025-11-25, 2025-06-18, 2025-03-26 and older for clients that open with `initialize` ([ADR 0012](adr/0012-major-dependency-upgrades.md)). `MCP_LEGACY_PROTOCOL=reject` serves 2026-07-28 only |
| Sessions | none for 2026-07-28: every `POST` is self-contained and any replica answers it. Clients of the earlier revisions get a session (`Mcp-Session-Id`) unless `MCP_STATELESS=true` |
| Routing headers (2026-07-28) | `MCP-Protocol-Version`, `Mcp-Method` and, for `tools/call`, `resources/read` and `prompts/get`, `Mcp-Name`. The server answers 400 (JSON-RPC error -32020) when a header is missing or disagrees with the body, so a gateway may route and apply policy by header without parsing the body |
| Caching (2026-07-28) | list results and `server/discover` carry `cacheScope: "private"` and `ttlMs: 0`: the tool list depends on the caller, so a gateway must not serve one caller's list to another |
| Authentication | OAuth 2.0 bearer token on every request, validated by the server: signature, issuer, audience, expiry, optional client allowlist |
| Discovery | RFC 9728 metadata at `/.well-known/oauth-protected-resource/mcp` (and `/.well-known/oauth-protected-resource`); 401 and 403 answers carry `WWW-Authenticate` with `resource_metadata` and the needed scope |
| Authorization | scopes `sap.read` ⊂ `sap.write` ⊂ `sap.destructive` per tool call; the tool list is built per caller ([ADR 0013](adr/0013-tool-visibility-and-payload-access.md)) |
| Probes | `/livez`, `/readyz`, `/health`, answered without authentication |

Rules that hold behind any gateway:

- **Keep the server's own token check.** A gateway that authenticates callers does not replace it:
  inside a private network the server is still reachable by everything else in that network.
  Leave `MCP_ALLOW_UNAUTHENTICATED` off and let the gateway pass the caller's `Authorization` header
  on. The token must be issued for this server (its audience); a token for the gateway or for
  another API is refused.
- **Set `MCP_PUBLIC_URL` to the URL clients use**, which is the gateway's. The metadata document
  names it as the resource, and clients compare it with the URL they connected to. Route
  `/.well-known/oauth-protected-resource` (with and without the `/mcp` suffix) to the server too.
- **Set `MCP_ALLOWED_HOSTS`** to the host name the gateway sends to the server, and
  **`MCP_TRUST_PROXY`** to the number of proxies in front, so that the per-client rate limit and
  session quota see the caller's address and not the gateway's.
- **Per-tool rules belong in the server.** Gateways apply their policies to the MCP endpoint as a
  whole. Which tools a caller may use is decided here, from the scopes of its token, and which tools
  a deployment offers at all from `MCP_ALLOWED_TOOLS`.
- **Do not share a cached tool list between callers.** `tools/list` differs with the caller's
  scopes. Either do not cache it in the gateway, key the cache by caller, or set
  `MCP_TOOL_VISIBILITY=all` so that every caller gets the same list (each call is still checked).
- **Do not buffer responses.** Answers can be event streams.

## 2. Microsoft Entra ID as the issuer

Entra access tokens differ from RFC 9068 tokens in four ways that the server has options for:

| Entra | Option |
|---|---|
| Scopes are requested as `<application ID URI>/<name>` and issued in `scp` as `<name>` | `MCP_AUTH_SCOPE_PREFIX=<application ID URI>/` |
| Application tokens carry app roles in `roles`, not scopes | `MCP_AUTH_SCOPE_CLAIMS=scp,roles` |
| The client application is in `azp` (v2 tokens) or `appid` (v1 tokens) | read automatically; restrict with `MCP_AUTH_ALLOWED_CLIENTS` |
| `sub` differs per application for the same user; `oid` does not | `MCP_AUTH_SUBJECT_CLAIM=oid` |

### Set-up

1. **Register an application for the server.** Under *Expose an API*, set the application ID URI to
   the address of the server, as
   [Microsoft recommends](https://learn.microsoft.com/en-us/entra/agent-id/secure-mcp-server-with-entra-id):
   `https://<public host>/mcp`. Its domain has to be
   [verified in your tenant](https://learn.microsoft.com/en-us/entra/identity-platform/identifier-uri-restrictions).
   Add three scopes: `sap.read`, `sap.write` and `sap.destructive`.

   For callers without a user (services, scheduled agents), also add three app roles with
   "Applications" as allowed member type. Entra refuses a role that has the value of a scope ("It
   contains duplicate value"), so put the application ID URI in front:
   `https://<public host>/mcp/sap.read`, and the same for the other two. The server takes this
   prefix off.
2. **Ask for v2 access tokens**: set `requestedAccessTokenVersion` to `2` in the application
   manifest. The tokens then have `iss` `https://login.microsoftonline.com/<tenant id>/v2.0` and
   `aud` `<application id>`.
3. **Register each client application** (the agent or the MCP client) and grant it the scopes or
   app roles it needs: a monitoring agent gets `sap.read` only. Entra ID does not register clients
   dynamically, so an MCP client needs its client ID configured.
4. **Configure the server:**

   ```bash
   MCP_AUTH_ISSUER=https://login.microsoftonline.com/<tenant id>/v2.0
   MCP_AUTH_AUDIENCE=<application id>
   MCP_PUBLIC_URL=https://<public host>/mcp
   MCP_AUTH_SCOPE_PREFIX=https://<public host>/mcp/
   MCP_AUTH_SCOPE_CLAIMS=scp,roles
   MCP_AUTH_SUBJECT_CLAIM=oid
   MCP_AUTH_ALLOWED_CLIENTS=<client application id>,<another client application id>
   ```

What the server then accepts: tokens signed by your tenant, issued for this application, from one
of the listed client applications, with at least `sap.read`. A token of the same tenant for
Microsoft Graph or for another API is refused because its audience differs, whatever scopes it has.

What was tried with Entra ID on 2 January 2027, with versions 5.0.0 and 5.0.1 and a stand-in for SAP:

| Application ID URI | Caller | Result |
|---|---|---|
| the address of the server | a person with a device code, who names this address as `resource` | works |
| `api://<application id>` | a person with a device code, and a service with the app role `api://<application id>/sap.read` | works |
| `api://<application id>` | both, if they name the address of the server as `resource` | Entra refuses with `AADSTS9010010` |

The callers could read and change nothing. A token for Microsoft Graph, one from a client that isn't
listed and one with a changed role were refused. The audit records named the client, and the person
who had delegated the access. Not tried: an MCP client that signs in by itself, and a service whose
role starts with the address.

Notes:

- **`api://<application id>` as the application ID URI** is enough for services and device codes. An
  MCP client that signs in by itself has to name the address of the server as `resource`
  ([MCP specification](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization#resource-parameter-implementation)),
  which Entra refuses then. With this form, `MCP_AUTH_SCOPE_PREFIX` and the values of the app roles
  start with `api://<application id>/`. To change from one form to the other, change all three.
- With v1 tokens the values are `MCP_AUTH_ISSUER=https://sts.windows.net/<tenant id>/` (with the
  trailing slash) and `MCP_AUTH_AUDIENCE=<application ID URI>`. `MCP_AUTH_AUDIENCE` takes a
  comma-separated list when both forms are in use.
- The issuer is one tenant. The multi-tenant endpoints (`common`, `organizations`) are not
  supported, because the issuer of a token must match the configured one exactly.
- The signing keys are found through the issuer's discovery document. Set `MCP_AUTH_JWKS_URI`
  if the server cannot reach it.
- A caller that gets a token with more scopes later has to open a new MCP session to see the
  additional actions (in stateless mode the next request is enough).

## 3. Azure API Management

API Management can expose an existing MCP server and put its policies in front of it. From
Microsoft's documentation
([Expose and govern an existing MCP server](https://learn.microsoft.com/azure/api-management/expose-existing-mcp-server)):

- The backend server "must conform to MCP version `2025-06-18` or later". This server does. The page
  does not say whether API Management forwards requests of MCP 2026-07-28 (no `initialize`, the
  `Mcp-Method` and `Mcp-Name` headers); the server keeps serving the earlier revisions for that
  reason. Not verified against an instance.
- Streamable HTTP is supported as the transport of the backend.
- Policies "apply to all API operations exposed as tools in the MCP server": there is no policy per
  tool.
- Policies must not read the response body (`context.Response.Body`), because that buffers the
  stream.

Recommended set-up:

| Step | Setting |
|---|---|
| Backend | the server's `https://<internal host>/mcp`, Streamable HTTP |
| Replicas | `MCP_STATELESS=true` on the server when there is more than one, so that clients of the earlier MCP revisions need no session affinity either. Whether API Management keeps requests of one `Mcp-Session-Id` on one backend is not stated in its documentation |
| Inbound policy | validate the Entra token (`validate-azure-ad-token` with the server's application ID as audience and the allowed client application IDs), then rate limits per caller |
| Token to the backend | pass the caller's `Authorization` header on unchanged; the server validates it again (section 1) |
| Server | `MCP_PUBLIC_URL=https://<gateway host>/<path>/mcp`, `MCP_ALLOWED_HOSTS=<internal host>`, `MCP_TRUST_PROXY=1`, the Entra options of section 2 |
| Metadata | route `/.well-known/oauth-protected-resource` to the server |
| Network | let only API Management reach the server's port |

Not stated in the documentation, and not tested: support for the MCP revision 2026-07-28 and its
`Mcp-Method` and `Mcp-Name` headers, whether the gateway caches `tools/list`, and whether it passes on what a
client puts into `_meta`. Without that, a server with
[`MCP_APPROVAL=grant`](operations.md#changes-with-approval) refuses every change.

## 4. MCP Gateway of SAP Integration Suite

SAP's API Policy lets agents use SAP's APIs only through architectures SAP endorses, and its MCP
Gateway is one of them ([sap-api-policy.md](sap-api-policy.md)). SAP's reference architecture
[Third-Party MCP Access to SAP Solutions](https://architecture.learning.sap.com/docs/ref-arch/137800)
recommends it as the governed entry point and says that external MCP servers can be onboarded under
the same entry point. The gateway then acts as a proxy: you create an MCP server artifact in SAP
Integration Suite with this server as its source, and agents connect to that artifact.

From SAP's documentation, read on 2026-12-24
([MCP Server](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/mcp-server-9eb9239.md),
[remote MCP server as the source](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/create-an-mcp-server-using-remote-mcp-server-as-the-source-742216d.md),
[its destination](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/configure-a-destination-to-connect-an-mcp-server-to-a-remote-mcp-server-1c8b388.md),
[its configuration](https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/configure-an-mcp-server-created-by-connecting-to-a-remote-mcp-server-edb5d69.md)):

| Topic | What SAP documents | What it means here |
|---|---|---|
| Availability | depends on the service plan (SAP Note 2903776); needs the API Management capability and the Integration Cell runtime | check your plan first |
| MCP revisions | 2025-11-25 and 2026-07-28 | the server speaks both |
| Connection | Streamable HTTP, and only destinations of proxy type `Internet` | `https://<public host>/mcp` must be reachable from SAP's cloud, so leave the server's authentication on |
| Identity | the gateway signs in with the credentials of a destination: `OAuth2ClientCredentials`, `OAuth2JWTBearer`, a client certificate and others | with `OAuth2ClientCredentials` every agent arrives as the same client. Its scopes decide what all of them may do, and the audit records here name that client; look for the person in the gateway's logs. Give it `sap.read` only, unless every caller may make changes |
| Size | up to 50 tools and 30 resources per MCP server | since 3.3 this server offers more than 50 tools when all six domains are configured. Configure fewer domains, name the tools you need in [`MCP_ALLOWED_TOOLS`](operations.md#offering-only-some-tools), or create two artifacts with a part of the tools each |
| Approvals | nothing about questions to the user or `_meta` | try a harmless change before you rely on [`MCP_APPROVAL`](operations.md#changes-with-approval) behind the gateway. With `grant`, the `client_id` of an approval is the client of the destination |
| Updates | tools and resources are copied when the artifact is created, and compared again with *Synchronize*; prompts are not synchronised | synchronise after every update of this server that changes `tools/list` (see the CHANGELOG) |

Nothing here was run against an SAP MCP Gateway. The rules of section 1 apply, except that the gateway
presents its destination's token instead of the caller's.

The reference architecture also asks that a server calls SAP in the name of the user, through a
token exchange. This server calls SAP with one technical user per SAP service
([ADR 0011](adr/0011-per-user-identity-toward-sap.md)); section 11 of the
[operations runbook](operations.md) lists where it stands on each requirement.
