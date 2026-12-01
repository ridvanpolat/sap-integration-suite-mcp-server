/**
 * src/transports/stdio.ts
 *
 * STDIO transport: one MCP session over stdin/stdout. stdout carries only
 * JSON-RPC frames; diagnostics go to stderr. The process exits when the
 * client closes stdin or on SIGINT/SIGTERM.
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer, createSessionLogger } from "../app.js";
import { loadEnvConfig } from "../config/env.js";
import { createRuntime } from "../runtime.js";
import { installShutdown } from "./lifecycle.js";
import { startMetricsServer } from "./metrics-server.js";

export async function runStdioServer(): Promise<void> {
  const runtime = createRuntime(loadEnvConfig());
  const server = await createServer({ runtime });
  const transport = new StdioServerTransport();

  const metricsServer = await startMetricsServer(runtime);
  const shutdown = installShutdown("STDIO", 5_000, async () => {
    runtime.lifecycle.draining = true;
    await server.close();
    metricsServer?.close();
  });
  process.stdin.once("end", () => shutdown("stdin closed by the client"));

  await server.connect(transport);
  createSessionLogger(server, runtime.logger).info("server.connected", {
    transport: "stdio",
    domains: runtime.domains.map((d) => d.entry.key),
  });
}
