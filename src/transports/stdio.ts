/**
 * src/transports/stdio.ts
 *
 * STDIO transport: one MCP connection over stdin/stdout, for clients of MCP 2026-07-28 and of
 * the earlier revisions alike. stdout carries only JSON-RPC frames; diagnostics go to stderr.
 * The process exits when the client closes one of its pipes or on SIGINT/SIGTERM.
 */

import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createServer, createSessionLogger } from "../app.js";
import { loadEnvConfig } from "../config/env.js";
import { assertFilesAnswer } from "../core/credentials/service.js";
import { watchCertificates } from "../core/credentials/watch.js";
import { createRuntime, startAudit } from "../runtime.js";
import { installShutdown } from "./lifecycle.js";
import { startMetricsServer } from "./metrics-server.js";

export async function runStdioServer(): Promise<void> {
  const config = loadEnvConfig();
  await assertFilesAnswer(config);
  const runtime = createRuntime(config);
  // Loads and registers every configured domain once, so a broken domain is reported at start.
  await (await createServer({ runtime })).close();
  await startAudit(runtime, { transport: "stdio" });
  watchCertificates(runtime.credentials, runtime.logger);

  // The opening message of the client selects the protocol era; one server instance then serves
  // the connection. A `server/discover` probe is answered by an instance of its own.
  const connected = { transport: "stdio", domains: runtime.domains.map((d) => d.entry.key) };
  let announced = false;
  const connection = serveStdio(
    (ctx) =>
      createServer({
        runtime,
        onConnected: (server) => {
          if (announced) return;
          announced = true;
          // A client of the earlier revisions also receives the event as a log notification.
          const logger = ctx.era === "legacy" ? createSessionLogger(server, runtime.logger) : runtime.logger;
          logger.info("server.connected", connected);
        },
      }),
    {
      legacy: runtime.config.legacyProtocol,
      onerror: (error) => runtime.logger.warn("stdio.error", { transport: "stdio", message: error.message }),
    },
  );

  const metricsServer = await startMetricsServer(runtime);
  const { auditOutput } = runtime.config;
  const shutdown = installShutdown("STDIO", { graceMs: 5_000, auditOutput }, async () => {
    runtime.lifecycle.draining = true;
    await connection.close();
    await runtime.agentAudit?.stop();
    metricsServer?.close();
  });
  process.stdin.once("end", () => shutdown("stdin closed by the client"));
  // The SDK stops reading stdin then, so nobody would see its end.
  process.stdout.on("error", () => shutdown("stdout closed by the client"));

  runtime.logger.info("server.started", connected);
}
