/**
 * scripts/perf/load-test.ts
 *
 * Measures the performance budgets of docs/performance.md against a local
 * stub SAP server (127.0.0.1, no external network):
 *   1. session construction time and heap per session (all six domains)
 *   2. tool-pipeline overhead versus a direct client call
 *   3. Streamable HTTP throughput and latency with concurrent clients
 *
 * Run: node --expose-gc --import tsx scripts/perf/load-test.ts [--seconds 10] [--clients 16]
 *      [--protocol 2026-07-28]  (HTTP part: clients of MCP 2026-07-28, one server per request,
 *      instead of clients of the earlier revisions with a session each)
 *      [--audit <absolute path>]  (with audit records in this file, docs/adr/0017)
 * Output: one JSON document on stdout.
 */

import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createServer } from "../../src/app.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { parseHttpConfig } from "../../src/config/http.js";
import { createRuntime } from "../../src/runtime.js";
import { createStreamableHttpApp } from "../../src/transports/http/streamable-app.js";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2)
  args.set(process.argv[i]?.replace(/^--/, "") ?? "", process.argv[i + 1] ?? "");
const SECONDS = Number(args.get("seconds") ?? 10);
const CLIENTS = Number(args.get("clients") ?? 16);
const MODERN = args.get("protocol") === "2026-07-28";
const AUDIT = args.get("audit");

const gc = (globalThis as { gc?: () => void }).gc;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mean = sorted.reduce((a, b) => a + b, 0) / Math.max(1, sorted.length);
  return {
    count: sorted.length,
    mean: +mean.toFixed(3),
    p50: +percentile(sorted, 50).toFixed(3),
    p95: +percentile(sorted, 95).toFixed(3),
    p99: +percentile(sorted, 99).toFixed(3),
  };
}

async function startStub(): Promise<{ url: string; close: () => Promise<void> }> {
  const body = JSON.stringify({ d: { results: [{ Id: "Pkg1", Name: "Package 1", Version: "1.0.0" }] } });
  const server = createHttpServer((req, res) => {
    if (req.method === "POST" && req.url?.endsWith("/oauth/token")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: "perf-token", expires_in: 3600 }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(body);
  });
  server.keepAliveTimeout = 30_000;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

async function main(): Promise<void> {
  const stub = await startStub();
  // The request rate limit is off: this script measures the server, not the limit.
  const env: Record<string, string> = {
    LOG_LEVEL: "error",
    SAP_MAX_CONCURRENCY: "64",
    SAP_MAX_QUEUE: "1024",
    SAP_RATE_LIMIT_PER_MINUTE: "0",
    ...(AUDIT && { MCP_AUDIT_OUTPUT: AUDIT, MCP_CUSTOMER: "acme", MCP_TENANT: "acme-test" }),
  };
  for (const prefix of ["SAP_CPI", "SAP_APIM", "SAP_EM", "SAP_IA", "SAP_EIC"]) {
    env[`${prefix}_URL`] = stub.url;
    env[`${prefix}_TOKEN_URL`] = `${stub.url}/oauth/token`;
    env[`${prefix}_CLIENT_ID`] = "perf";
    env[`${prefix}_CLIENT_SECRET`] = "perf";
  }
  Object.assign(env, {
    SAP_OC_URL: stub.url,
    SAP_OC_USER_SECRET: "u",
    SAP_OC_ORG_SECRET: "o",
    MCP_MAX_CONCURRENT_TOOL_CALLS: "64",
  });
  const config = parseEnvConfig(env);
  const runtime = createRuntime(config);

  // 1. Session construction and memory --------------------------------------------------
  const firstStart = performance.now();
  await createServer({ runtime });
  const firstSessionMs = performance.now() - firstStart;

  const constructionSamples: number[] = [];
  for (let i = 0; i < 50; i++) {
    const t = performance.now();
    await createServer({ runtime });
    constructionSamples.push(performance.now() - t);
  }

  gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  const SESSIONS = 200;
  const held: Array<{ client: Client }> = [];
  for (let i = 0; i < SESSIONS; i++) {
    const server = await createServer({ runtime });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "perf", version: "1" });
    await client.connect(ct);
    held.push({ client });
  }
  gc?.();
  const heapPerSessionKiB = (process.memoryUsage().heapUsed - heapBefore) / SESSIONS / 1024;

  // 2. Pipeline overhead ----------------------------------------------------------------
  const probe = held[0]?.client as Client;
  const cpi = runtime.domain("cloud-integration")?.client;
  if (!cpi) throw new Error("CPI client missing");
  for (let i = 0; i < 200; i++) await cpi.get("/api/v1/IntegrationPackages('Pkg1')");
  for (let i = 0; i < 200; i++)
    await probe.callTool({ name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "Pkg1" } });
  const direct: number[] = [];
  const viaPipeline: number[] = [];
  for (let i = 0; i < 2_000; i++) {
    let t = performance.now();
    await cpi.get("/api/v1/IntegrationPackages('Pkg1')");
    direct.push(performance.now() - t);
    t = performance.now();
    await probe.callTool({ name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "Pkg1" } });
    viaPipeline.push(performance.now() - t);
  }
  for (const h of held) await h.client.close();
  held.length = 0;

  // 3. Streamable HTTP throughput ------------------------------------------------------------
  const http = parseHttpConfig(
    { MCP_ALLOW_UNAUTHENTICATED: "true", MCP_RATE_LIMIT_PER_MINUTE: "0", MCP_MAX_SESSIONS_PER_CLIENT: "1000" },
    0,
  );
  const app = createStreamableHttpApp({ http, createSessionServer: () => createServer({ runtime }) });
  const listener = app.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", () => resolve()));
  const mcpUrl = new URL(`http://127.0.0.1:${(listener.address() as AddressInfo).port}/mcp`);

  const clients: Client[] = [];
  for (let i = 0; i < CLIENTS; i++) {
    const c = new Client(
      { name: `load-${i}`, version: "1" },
      { versionNegotiation: { mode: MODERN ? { pin: "2026-07-28" } : "legacy" } },
    );
    await c.connect(new StreamableHTTPClientTransport(mcpUrl));
    clients.push(c);
  }
  const latencies: number[] = [];
  let errors = 0;
  const cpuStart = process.cpuUsage();
  const deadline = Date.now() + SECONDS * 1000;
  let peakRss = process.memoryUsage().rss;
  await Promise.all(
    clients.map(async (c) => {
      while (Date.now() < deadline) {
        const t = performance.now();
        try {
          const r = await c.callTool({
            name: "sap_cpi_manage_package",
            arguments: { action: "get", packageId: "Pkg1" },
          });
          if (r.isError) errors++;
        } catch {
          errors++;
        }
        latencies.push(performance.now() - t);
        peakRss = Math.max(peakRss, process.memoryUsage().rss);
      }
    }),
  );
  const cpu = process.cpuUsage(cpuStart);
  const protocol = clients[0]?.getNegotiatedProtocolVersion();
  for (const c of clients) await c.close();
  await app.close();
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  await stub.close();

  const directSummary = summarize(direct);
  const pipelineSummary = summarize(viaPipeline);
  const result = {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    gcExposed: Boolean(gc),
    sessions: {
      firstSessionMs: +firstSessionMs.toFixed(2),
      constructionMs: summarize(constructionSamples),
      heapPerSessionKiB: +heapPerSessionKiB.toFixed(1),
      measuredSessions: SESSIONS,
    },
    pipeline: {
      directClientMs: directSummary,
      toolCallInMemoryMs: pipelineSummary,
      overheadMeanMs: +(pipelineSummary.mean - directSummary.mean).toFixed(3),
    },
    streamableHttp: {
      protocol,
      clients: CLIENTS,
      seconds: SECONDS,
      calls: latencies.length,
      errors,
      callsPerSecond: +(latencies.length / SECONDS).toFixed(1),
      latencyMs: summarize(latencies),
      cpuSecondsPerCall: +((cpu.user + cpu.system) / 1e6 / Math.max(1, latencies.length)).toFixed(6),
      peakRssMiB: +(peakRss / 1024 / 1024).toFixed(1),
    },
  };
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
