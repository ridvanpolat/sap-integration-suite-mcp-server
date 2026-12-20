# ADR 0011 — Per-user or per-tenant identity toward SAP

- Status: **Accepted**: one technical identity per SAP service and deployment; per-user identity is
  not implemented (owner decision of 2026-12-20)
- Findings: SC2

## Context

Each domain uses one technical identity (OAuth2 client credentials or Open Connectors secrets)
per process. Every MCP user, once authenticated (ADR 0002), acts in SAP with that identity. SAP
audit logs therefore show the technical user, and SAP-side authorizations cannot differ per user.

## Requirement (if per-user identity is needed)

- An OAuth2 token exchange toward SAP: SAP BTP supports the JWT bearer grant
  (`urn:ietf:params:oauth:grant-type:jwt-bearer`) through XSUAA / SAP Cloud Identity Services when
  the MCP issuer is trusted by the subaccount (principal propagation). On-premise targets need the
  Connectivity service.
- Token caches keyed by subject and audience; CSRF cookie jars keyed by subject (they bind to the
  SAP session).
- Multi-tenant: tenant-scoped configuration (one manifest entry per tenant and domain), tenant
  claim mapping, and isolation of breakers and bulkheads per tenant.

## Impact

Rewrites the auth provider and CSRF manager keys, the runtime composition (per-subject client
pools) and the configuration model; requires SAP trust configuration per subaccount. The current
design keeps these concerns behind `AuthProvider` and `CsrfManager` interfaces so the change stays
local.

## Decision

- A deployment calls each SAP service with one technical identity, as before. Per-user and
  per-tenant identity toward SAP are not implemented.
- What a caller may do is limited on this server: scopes per access level (ADR 0002, ADR 0003), the
  tool list per caller and the payload switch (ADR 0013). Deployments for a wide audience run with
  `MCP_TOOL_PROFILE=read-only`. Write and destructive access goes to a separate deployment for the
  few callers who need it, whose SAP service keys carry only the roles those callers may use. When
  SAP-side authorizations must differ between groups of callers, each group gets its own deployment.
- The caller is named in this server's audit, `tool.call` and `sap.request` records, and the
  correlation and trace ids sent with every SAP request link those records to SAP's logs (ADR 0006).
- Token exchange toward SAP is evaluated per SAP service when a concrete requirement appears, for
  example an audit that must show the end user in SAP's own logs. The requirement above is the
  starting point; the implementation would get its own ADR.

## Consequences

- SAP's logs show the technical user for every call. Finding the end user takes this server's
  records, joined on the correlation or trace id.
- A leaked service key gives the technical user's roles, not one user's. Keys stay with the
  operator's secret store, and each deployment's key carries only the roles of its audience.
- No code change. The `AuthProvider` and `CsrfManager` interfaces keep a later token exchange local.
