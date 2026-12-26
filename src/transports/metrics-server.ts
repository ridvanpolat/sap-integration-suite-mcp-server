/**
 * src/transports/metrics-server.ts
 *
 * Operations listener, separate from the MCP port and bound to
 * MCP_METRICS_HOST (default 127.0.0.1). Started only when MCP_METRICS_PORT is
 * set. Endpoints:
 *   GET /metrics  Prometheus text exposition
 *   GET /status   readiness with per-domain circuit state and the audit records (not on the public port)
 *   GET /livez    process liveness
 */

import { createServer, type Server } from "node:http";
import type { Runtime } from "../runtime.js";

export type Readiness = "ready" | "degraded" | "draining";

/** Readiness from cached signals only: draining flag, domain registration, circuit state and audit records. */
export function readiness(runtime: Runtime): {
  status: Readiness;
  domains: Array<{ domain: string; circuit: string; registration: "ok" | "failed" }>;
  /** Whether audit records are written; missing without MCP_AUDIT_OUTPUT. */
  audit?: "ok" | "failing";
} {
  const domains = runtime.domains.map((d) => ({
    domain: d.entry.key,
    circuit: d.client.circuitState,
    registration: d.registrationFailed ? ("failed" as const) : ("ok" as const),
  }));
  const audit = runtime.agentAudit && (runtime.agentAudit.works ? ("ok" as const) : ("failing" as const));
  const state = { domains, ...(audit && { audit }) };
  if (runtime.lifecycle.draining) return { status: "draining", ...state };
  const degraded = audit === "failing" || domains.some((d) => d.circuit !== "closed" || d.registration === "failed");
  return { status: degraded ? "degraded" : "ready", ...state };
}

export async function startMetricsServer(runtime: Runtime): Promise<Server | undefined> {
  const { port, host } = runtime.config.metrics;
  if (port === undefined) return undefined;
  const server = createServer((req, res) => {
    // There is no path if the address can't be parsed, such as `//`.
    const path = URL.parse(req.url ?? "/", "http://localhost")?.pathname;
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    if (path === "/metrics") {
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" });
      res.end(runtime.metrics.render());
      return;
    }
    if (path === "/status") {
      const state = readiness(runtime);
      res.writeHead(state.status === "draining" ? 503 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ...state, inFlight: runtime.lifecycle.inFlight }));
      return;
    }
    if (path === "/livez") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"status":"ok"}');
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  runtime.logger.info("server.metrics.listening", {
    host,
    port: typeof address === "object" && address ? address.port : port,
  });
  return server;
}
