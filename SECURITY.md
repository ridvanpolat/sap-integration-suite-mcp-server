# Security Policy

## Supported versions

Security fixes are released in the latest version on npm and GHCR. Older versions do not receive
fixes.

## Reporting a vulnerability

Please report vulnerabilities privately — do not open a public issue.

1. If the *Security* tab of this repository offers *Report a vulnerability*, use it (GitHub private
   vulnerability reporting). Otherwise e-mail the maintainer listed in `package.json`.
2. Include the affected version, the transport (STDIO or Streamable HTTP), a description of the
   impact, and steps or a proof of concept. Do not include real SAP credentials or customer data.
3. You will receive an acknowledgement and an assessment. Please allow time for a fix before
   publishing details; disclosure is coordinated with you.

## Security model in brief

- **One SAP identity per process.** Each configured domain uses one technical identity (OAuth2
  client credentials or Open Connectors secrets). Every caller acts in SAP with that identity.
- **STDIO** trusts the local process boundary; credentials come from the environment.
- **The HTTP transport** requires OAuth 2.0 bearer tokens (JWT; signature, issuer, audience and expiry
  validated) unless `MCP_ALLOW_UNAUTHENTICATED=true` is set explicitly. Scopes are enforced per tool
  call; sessions are bound to the token subject.
- **Exposure defaults**: loopback bind, CORS off, foreign `Origin` refused, `Host` validated,
  per-client rate limit and session quota.
- **Least privilege**: `MCP_TOOL_PROFILE=read-only` rejects every write and destructive call; MCP
  annotations mark destructive tools for clients that ask for confirmation.
- **Data handling**: secrets are masked in tool output and logs; logs never contain payloads at
  info level; error results do not echo query values or HTML pages. Tool output contains data from
  SAP and should be treated as untrusted by the agent that reads it; structured results keep text that
  others wrote in objects named `untrusted`.
- **Supply chain**: lockfile installs (`npm ci`), SHA-pinned GitHub Actions and Dependabot. The
  workflows run CodeQL, secret scanning, dependency review, a Trivy image scan and a CycloneDX SBOM;
  the release workflows add npm provenance and an image build provenance attestation.

Details: [docs/adr/0002](docs/adr/0002-inbound-authentication-http.md),
[0003](docs/adr/0003-tool-access-classification.md),
[0008](docs/adr/0008-output-redaction.md), [0011](docs/adr/0011-per-user-identity-toward-sap.md).
