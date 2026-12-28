# ADR 0025 — Streamable HTTP is the only transport

- Status: Accepted (owner decision of 2026-12-27), since 4.0.0
- Related: ADR 0002 (inbound authentication), ADR 0010 (HTTP+SSE removed), ADR 0011 (technical identity), ADR 0017 (audit records), ADR 0021 (changes with approval)

## Context

The server could be reached in two ways: as a service over Streamable HTTP, and over STDIO, as the child process of
one person's client. What it takes to run the server in a company belongs to the first one:

| | Streamable HTTP | STDIO |
|---|---|---|
| Who calls | the caller of a validated token | nobody knows |
| What a caller may do | what the scopes of the token allow | whatever the deployment allows |
| Where the service key of SAP lies | on the server | in the settings of a client, on each person's computer |
| Audit records | name the client and, where the token proves it, the person | name nobody |
| Changes with approval | `confirm` and `grant` | `confirm` only |
| Rate limit per caller, probes, replicas | yes | no |

The server has one technical identity toward SAP (ADR 0011). So over STDIO, whoever has the file with the settings has
all the roles of the service key, and neither SAP's log nor the server's can tell people apart.

STDIO also had rules of its own: stdout was reserved for the protocol, and the process had to notice that its client
is gone. Each needed code and tests that HTTP doesn't need.

## Decision

1. **Streamable HTTP is the only transport.** The entry point for STDIO, its transport and its npm scripts are deleted.
   No setting brings it back.
2. **Both commands of the package start the HTTP server**: `sap-integration-suite-mcp-server` and
   `sap-integration-suite-mcp-server-http`. A deployment that is served over HTTP needs no change, whichever it uses.
3. **The start stays fail closed** (ADR 0002). A client that still starts the server as its child process gets no
   connection. Without `MCP_AUTH_ISSUER` and `MCP_AUTH_AUDIENCE` the process ends, and its message names this change.
4. **`MCP_APPROVAL=confirm` always needs a state key** (`MCP_STATE_KEY` or `MCP_STATE_KEY_FILE`). Over STDIO the server
   made one for itself.
5. **`--check` always covers the settings for clients**: the token issuer, its signing keys and what reduces protection.
6. **Audit records stay `agent-audit/v1`.** `settings.transport` is always `streamable-http` now. The schema still
   accepts `stdio`, because records of earlier versions have it.

## Alternatives considered

- **STDIO stays, off unless a setting turns it on.** Both sets of rules and tests would stay, and so would a way in
  without signing in.
- **A package of its own for STDIO.** All it could do is pass messages on between the two transports. That needs nothing
  of this server.
- **One release that only warns.** It would reach whoever reads the log of a child process. 3.5.1 stays on npm, and a
  client that names this version in its settings isn't affected.

## Consequences

- It breaks every client that starts the server itself, so the version is 4.0.0. The
  [README](../../README.md#connecting-mcp-clients) shows how clients connect by address instead.
- A client that starts the package without naming a version (`npx -y sap-integration-suite-mcp-server`) loses its
  connection with the release. `sap-integration-suite-mcp-server@3.5.1` keeps it, and gets no fixes any more.
- `MCP_ALLOW_UNAUTHENTICATED=true` had no effect over STDIO. A client that still starts the server with this setting
  opens a port without sign-in, on `127.0.0.1` unless `HOST` says otherwise, and the server goes on running when the
  client ends. The changelog says to remove the setting there.
- Claude Desktop reaches a server by address only
  [from Anthropic's cloud](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp),
  not from the computer that it runs on. A server in a private network needs a tunnel or a gateway for it.
- To try the server on one computer, `MCP_ALLOW_UNAUTHENTICATED=true` is enough. It listens on `127.0.0.1` unless `HOST`
  says otherwise.
- One transport has one security model to explain, test and review.
