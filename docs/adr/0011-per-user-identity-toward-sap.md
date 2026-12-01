# ADR 0011 — Per-user or per-tenant identity toward SAP

- Status: **Proposed — requirement documented, not implemented**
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
local. Until then, the mitigations are inbound authentication, scopes, the read-only profile and
audit records that name the MCP subject.
