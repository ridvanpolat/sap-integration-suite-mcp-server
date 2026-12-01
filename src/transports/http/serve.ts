/**
 * src/transports/http/serve.ts
 *
 * Shared bootstrap of the HTTP entry points: parse and validate the transport
 * configuration (fail closed), warn about risky settings at every start,
 * listen, and shut down gracefully on SIGINT/SIGTERM.
 */

import type { Server } from "node:http";
import { createServer as createMcpServer } from "../../app.js";
import { loadEnvConfig } from "../../config/env.js";
import { assertAuthenticationConfigured, parseHttpConfig, type HttpConfig } from "../../config/http.js";
import { createRuntime } from "../../runtime.js";
import { installShutdown, runEntry } from "../lifecycle.js";
import { readiness, startMetricsServer } from "../metrics-server.js";
import { sleep } from "../../core/http/resilience.js";
import { isLoopbackHostname } from "../../config/shared.js";
import type { HttpAppOptions, TransportKind } from "./app-base.js";
import { createSseApp } from "./sse-app.js";
import { createStreamableHttpApp } from "./streamable-app.js";

const DEFAULT_PORTS: Record<TransportKind, number> = { sse: 3000, "streamable-http": 3001 };
const PATHS: Record<TransportKind, string> = { sse: "/sse", "streamable-http": "/mcp" };
const LABELS: Record<TransportKind, string> = { sse: "SSE", "streamable-http": "Streamable HTTP" };

/** Start-up warnings for settings that reduce protection; logged at every start. */
function startupWarnings(kind: TransportKind, http: HttpConfig): string[] {
  const warnings: string[] = [];
  if (!http.auth) {
    warnings.push(
      "MCP_ALLOW_UNAUTHENTICATED=true: inbound authentication is disabled; every client that can reach this port can call every tool with the server's SAP identity.",
    );
  }
  if (!isLoopbackHostname(http.host) && http.allowedHosts.length === 0) {
    warnings.push(
      `Bound to ${http.host} without MCP_ALLOWED_HOSTS: the Host header is not validated (DNS rebinding protection relies on authentication).`,
    );
  }
  if (kind === "sse") {
    warnings.push("The HTTP+SSE transport is deprecated by the MCP specification; migrate clients to Streamable HTTP.");
  }
  return warnings;
}

async function runHttpServer(
  kind: TransportKind,
  env: Record<string, string | undefined> = process.env,
): Promise<Server> {
  const http = parseHttpConfig(env, DEFAULT_PORTS[kind]);
  assertAuthenticationConfigured(http);

  // One runtime per process: domain clients, token caches and breakers are shared by all sessions.
  const runtime = createRuntime(loadEnvConfig());
  const log = runtime.logger;
  for (const warning of startupWarnings(kind, http))
    log.warn("server.startup_warning", { transport: kind, message: warning });

  const options: HttpAppOptions = {
    http,
    logger: log,
    metrics: runtime.instruments,
    readiness: () => readiness(runtime).status,
    createSessionServer: (session) =>
      createMcpServer({ runtime, enforceScopes: session.authenticated, scopes: session.scopes }),
  };
  const created = kind === "sse" ? createSseApp(options) : createStreamableHttpApp(options);
  // Warm-up: load and register every configured domain once before accepting traffic, so the
  // first session does not pay the module-loading cost and a broken domain is reported at start.
  await (await createMcpServer({ runtime })).close();

  const server = await new Promise<Server>((resolve, reject) => {
    const s = created.app.listen(http.port, http.host, () => resolve(s));
    s.once("error", reject);
  });
  // Shutdown handling is in place before readiness is announced (no SIGTERM race).
  const ops: { metricsServer?: Server } = {};
  installShutdown(LABELS[kind], http.shutdownGraceMs, async () => {
    // 1. Fail readiness and stop accepting connections; 2. let in-flight tool calls finish
    // within most of the grace period; 3. close the sessions, which aborts what is left.
    runtime.lifecycle.draining = true;
    server.close();
    const deadline = Date.now() + Math.floor(http.shutdownGraceMs * 0.8);
    while (runtime.lifecycle.inFlight > 0 && Date.now() < deadline) await sleep(50);
    log.info("server.draining", { inFlight: runtime.lifecycle.inFlight });
    await created.close();
    server.closeAllConnections();
    ops.metricsServer?.close();
    ops.metricsServer?.closeAllConnections();
  });
  ops.metricsServer = await startMetricsServer(runtime);

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : http.port;
  const shownHost = http.host.includes(":") ? `[${http.host}]` : http.host;
  log.info("server.listening", {
    transport: kind,
    host: http.host,
    port,
    url: `http://${shownHost}:${port}${PATHS[kind]}`,
    authentication: http.auth ? "bearer" : "disabled",
    domains: runtime.domains.map((d) => d.entry.key),
  });
  return server;
}

/** Entry-point wrapper: any start-up failure is fatal and leaves stdout untouched. */
export function runHttpEntry(kind: TransportKind): void {
  runEntry(`SAP MCP Server (${LABELS[kind]})`, () => runHttpServer(kind));
}
