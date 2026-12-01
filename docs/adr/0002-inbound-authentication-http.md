# ADR 0002 — Fail-closed bearer authentication for HTTP transports

- Status: Accepted (the choice of issuer is an owner decision)
- Findings: S1 (OWASP API2, API4, API8)
- Specification checked: MCP 2026-07-28 *Authorization* (current revision) and 2025-11-25, which the
  installed SDK implements.

## Context

SSE and Streamable HTTP accepted every request, bound to `0.0.0.0`, answered any origin with
`Access-Control-Allow-Origin: *`, and executed tools under the server's SAP identity.

## Decision

- **Fail closed**: the HTTP entry points refuse to start unless bearer authentication is
  configured (`MCP_AUTH_ISSUER`, `MCP_AUTH_AUDIENCE`) or `MCP_ALLOW_UNAUTHENTICATED=true` is set; the
  opt-out logs a warning at every start.
- **Token validation** (resource-server role): JWT signature via the issuer's JWKS, `iss`, `aud`
  (RFC 8707 audience binding), `exp`/`nbf` with small clock tolerance, and an algorithm allowlist
  (`RS256, PS256, ES256` by default). JWKS location comes from `MCP_AUTH_JWKS_URI` or from the
  issuer's OpenID Connect / RFC 8414 discovery document, whose `issuer` must match exactly. Works
  with any OIDC-compliant issuer (SAP Cloud Identity Services, XSUAA, Entra ID, Keycloak, Auth0).
- Library: `jose` (MIT, zero dependencies, already in the tree through the MCP SDK). Hand-written
  JWS verification was rejected as an unnecessary security risk.
- **Protected Resource Metadata** (RFC 9728) is served at
  `/.well-known/oauth-protected-resource[/<path>]`; 401 responses carry
  `WWW-Authenticate: Bearer resource_metadata="…", scope="…"` through the SDK's `requireBearerAuth`.
- **Scopes** (configurable names, defaults `sap.read`, `sap.write`, `sap.destructive`) are
  hierarchical — destructive ⊇ write ⊇ read — as the specification requires servers to honour
  scope hierarchies. They are enforced per tool call (ADR 0003).
- **Network exposure**: default bind `127.0.0.1` (the container image sets `HOST=0.0.0.0`); CORS off
  unless `MCP_CORS_ORIGINS` lists origins; any other `Origin` receives 403 (MCP DNS-rebinding
  rule); `Host` validated with the SDK's `localhostHostValidation`/`hostHeaderValidation`
  (`MCP_ALLOWED_HOSTS`); per-client rate limit and per-client session quota; sessions are bound to
  the authenticated subject.
- STDIO keeps environment credentials, as the specification recommends.

## Alternatives considered

- *SDK `createMcpExpressApp`*: hard-codes a 100 kB JSON limit and writes warnings with `console`; the
  SDK's host-validation middleware is used directly instead.
- *SDK `mcpAuthMetadataRouter`*: also re-publishes the authorization server's metadata from this
  origin, which a pure resource server should not do; a small PRM handler is used instead.
- *Opaque-token introspection (RFC 7662)*: possible later behind the same `OAuthTokenVerifier`
  interface; not needed for JWT-issuing providers.

## Consequences

Breaking for operators who relied on an open HTTP endpoint: they must configure an issuer or opt
out explicitly. Clients must send `Authorization: Bearer` on every request.
