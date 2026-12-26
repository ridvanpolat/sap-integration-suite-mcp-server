/**
 * src/transports/http/serve.ts
 *
 * Bootstrap of the HTTP entry point: parse and validate the transport
 * configuration (fail closed), warn about risky settings at every start,
 * listen, and shut down gracefully on SIGINT/SIGTERM.
 */

import type { Server } from "node:http";
import { createServer as createMcpServer } from "../../app.js";
import { loadEnvConfig, type EnvConfig } from "../../config/env.js";
import { assertAuthenticationConfigured, parseHttpConfig, type HttpConfig } from "../../config/http.js";
import { assertFilesAnswer } from "../../core/credentials/service.js";
import { watchCertificates } from "../../core/credentials/watch.js";
import { createRuntime, startAudit } from "../../runtime.js";
import { checkRequested, installShutdown, runEntry } from "../lifecycle.js";
import { readiness, startMetricsServer } from "../metrics-server.js";
import { sleep } from "../../core/http/resilience.js";
import { isLoopbackHostname } from "../../config/shared.js";
import { HTTP_TRANSPORT, type HttpAppOptions } from "./app-base.js";
import { createStreamableHttpApp } from "./streamable-app.js";

const DEFAULT_PORT = 3001;
const MCP_PATH = "/mcp";
const LABEL = "Streamable HTTP";

/** Start-up warnings for settings that reduce protection; logged at every start. */
function startupWarnings(http: HttpConfig, { approval }: EnvConfig): string[] {
  const warnings: string[] = [];
  if (approval.mode === "grant") {
    warnings.push(
      "MCP_APPROVAL=grant: this process remembers which approvals were used, and no other process does. Run one replica, and stop it before the next one starts (Kubernetes: replicas 1, strategy Recreate).",
    );
  }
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
  return warnings;
}

async function runHttpServer(env: Record<string, string | undefined> = process.env): Promise<Server> {
  const http = parseHttpConfig(env, DEFAULT_PORT);
  assertAuthenticationConfigured(http);

  const config = loadEnvConfig();
  await assertFilesAnswer(config);
  // One runtime per process: domain clients, token caches and breakers are shared by all sessions.
  const runtime = createRuntime(config, { inbound: { transport: HTTP_TRANSPORT, auth: http.auth } });
  const log = runtime.logger;
  for (const warning of startupWarnings(http, runtime.config))
    log.warn("server.startup_warning", { transport: HTTP_TRANSPORT, message: warning });

  const options: HttpAppOptions = {
    http,
    logger: log,
    metrics: runtime.instruments,
    readiness: () => readiness(runtime).status,
    legacyProtocol: runtime.config.legacyProtocol,
    createSessionServer: (session) =>
      createMcpServer({
        runtime,
        enforceScopes: session.authenticated,
        scopes: session.scopes,
        sessionId: session.sessionId,
        grantedScopes: session.grantedScopes,
      }),
  };
  const created = createStreamableHttpApp(options);
  // Warm-up: load and register every configured domain once before accepting traffic, so the
  // first session does not pay the module-loading cost and a broken domain is reported at start.
  await (await createMcpServer({ runtime })).close();
  await startAudit(runtime, { transport: HTTP_TRANSPORT, issuer: http.auth?.issuer });
  watchCertificates(runtime.credentials, log);

  const server = await new Promise<Server>((resolve, reject) => {
    const s = created.app.listen(http.port, http.host, () => resolve(s));
    s.once("error", reject);
  }).catch(async (error: unknown) => {
    await runtime.agentAudit?.stop();
    throw error;
  });
  // Shutdown handling is in place before readiness is announced (no SIGTERM race).
  const ops: { metricsServer?: Server } = {};
  installShutdown(LABEL, { graceMs: http.shutdownGraceMs, auditOutput: config.auditOutput }, async () => {
    // 1. Fail readiness and stop accepting connections; 2. let in-flight tool calls finish
    // within most of the grace period; 3. close the sessions, which aborts what is left.
    runtime.lifecycle.draining = true;
    server.close();
    const deadline = Date.now() + Math.floor(http.shutdownGraceMs * 0.8);
    while (runtime.lifecycle.inFlight > 0 && Date.now() < deadline) await sleep(50);
    log.info("server.draining", { inFlight: runtime.lifecycle.inFlight });
    await created.close();
    await runtime.agentAudit?.stop();
    server.closeAllConnections();
    ops.metricsServer?.close();
    ops.metricsServer?.closeAllConnections();
  });
  ops.metricsServer = await startMetricsServer(runtime);

  const address = server.address();
  const port = typeof address === "object" && address ? address.port : http.port;
  const shownHost = http.host.includes(":") ? `[${http.host}]` : http.host;
  log.info("server.listening", {
    transport: HTTP_TRANSPORT,
    host: http.host,
    port,
    url: `http://${shownHost}:${port}${MCP_PATH}`,
    authentication: http.auth ? "bearer" : "disabled",
    sessions: http.stateless ? "stateless" : "stateful",
    domains: runtime.domains.map((d) => d.entry.key),
  });
  return server;
}

/** Entry-point wrapper: any start-up failure is fatal and leaves stdout untouched. */
export function runHttpEntry(): void {
  const check = async () => (await import("../../check.js")).runCheck({ http: true });
  runEntry(`SAP MCP Server (${LABEL})`, () => (checkRequested() ? check() : runHttpServer()));
}
