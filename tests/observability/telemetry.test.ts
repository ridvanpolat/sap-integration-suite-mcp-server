/**
 * tests/observability/telemetry.test.ts
 *
 * Phase 4 acceptance: structured JSON logs with the documented schema and no
 * secrets, audit records for mutating calls, the correlation header,
 * Prometheus metrics (including the separate listener), readiness, and one
 * end-to-end traced tool call with linked spans.
 */

import { once } from "node:events";
import { request, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, it, expect, afterEach, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { SpanStatusCode, context, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import {
  connectHarness,
  createFetchRecorder,
  CHARACTERIZATION_ENV,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { createServer, createSessionLogger } from "../../src/app.js";
import { createRuntime } from "../../src/runtime.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { readiness, startMetricsServer } from "../../src/transports/metrics-server.js";
import { createLogger, sdkDiagnostics } from "../../src/core/logger.js";
import { registerActiveDomains } from "../../src/core/registry.js";
import { DEFAULT_TOOL_POLICY } from "../../src/core/tools.js";
import { packageVersion } from "../../src/version.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

function captureStderr() {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    lines.push(
      ...String(chunk)
        .split("\n")
        .filter((l) => l.length > 0),
    );
    return true;
  });
  return {
    lines,
    restore: () => spy.mockRestore(),
    records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

const SECRETS = [
  "cpi-secret-value",
  "apim-secret-value",
  "oc-user-secret-value",
  "oc-org-secret-value",
  "stub-access-token",
  "stub-csrf-token",
  "stub-session",
  "kvm-secret-value",
  Buffer.from("cpi-client:cpi-secret-value").toString("base64"),
];

describe("structured logs", () => {
  it("writes one JSON record per tool call with the documented schema and no payloads", async () => {
    const out = captureStderr();
    try {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, LOG_LEVEL: "info" });
      await h.client.callTool({
        name: "sap_cpi_query_entities",
        arguments: { entity: "IntegrationPackages", filter: "Name eq 'payload-marker'" },
      });
      await h.client.callTool({ name: "sap_cpi_manage_designtime_artifact", arguments: { action: "get" } });
    } finally {
      out.restore();
    }
    const records = out.records();
    const calls = records.filter((r) => r["event"] === "tool.call");
    expect(calls).toHaveLength(2);
    for (const r of calls) {
      for (const key of [
        "timestamp",
        "level",
        "event",
        "toolName",
        "domain",
        "sessionId",
        "requestId",
        "durationMs",
        "outcome",
      ]) {
        expect(r, key).toHaveProperty(key);
      }
    }
    expect(calls[0]).toMatchObject({
      level: "info",
      toolName: "sap_cpi_query_entities",
      domain: "cloud-integration",
      outcome: "success",
    });
    expect(calls[1]).toMatchObject({ level: "warn", outcome: "error", errorCode: "INVALID_REQUEST" });
    expect(out.lines.join("\n")).not.toContain("payload-marker");
  });

  it("never writes secrets, tokens, cookies or authorization values, even at debug level", async () => {
    const out = captureStderr();
    try {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, LOG_LEVEL: "debug" });
      h.recorder.respondWith(({ url }) =>
        url.pathname.includes("keyMapEntryValues")
          ? Response.json({ d: { results: [{ name: "k", value: "kvm-secret-value" }] } })
          : undefined,
      );
      await h.client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "create", packageId: "P1" } });
      await h.client.callTool({
        name: "sap_apim_manage_key_value_map",
        arguments: { action: "list_entries", mapName: "M" },
      });
      await h.client.callTool({ name: "sap_oc_manage_hub", arguments: { action: "list" } });
    } finally {
      out.restore();
    }
    const text = out.lines.join("\n");
    expect(out.lines.length).toBeGreaterThan(5);
    for (const secret of SECRETS) expect(text, secret).not.toContain(secret);
    expect(text).not.toMatch(/Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._-]{8,}/);
    expect(text).not.toMatch(/"(authorization|cookie|x-csrf-token)":"(?!\[REDACTED\])/i);
    for (const line of out.lines) expect(() => JSON.parse(line) as unknown).not.toThrow();
  });

  it("masks credential-like keys and credential patterns in arbitrary fields", () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
    logger.info("probe", {
      password: "p1",
      nested: { client_secret: "s1" },
      message: "Authorization: Bearer abcdefghijklmnop",
      cookie: "JSESSIONID=xyz",
    });
    const record = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    expect(record).toMatchObject({
      password: "[REDACTED]",
      nested: { client_secret: "[REDACTED]" },
      cookie: "[REDACTED]",
    });
    expect(String(record["message"])).toBe("Authorization: Bearer [REDACTED]");
  });
});

describe("MCP log notifications", () => {
  it("carry masked, structured lifecycle events and warnings, and nothing else", async () => {
    const server = await createServer({ config: parseEnvConfig({}) });
    const client = new Client({ name: "log-test", version: "1.0.0" });
    const received: unknown[] = [];
    client.setNotificationHandler("notifications/message", (n) => {
      received.push(n.params);
    });
    const written: string[] = [];
    const logger = createSessionLogger(
      server,
      createLogger({ level: "debug", sink: (line) => void written.push(line) }),
    );

    logger.warn("server.startup_warning", { message: "before the client is connected" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    logger.info("server.connected", { transport: "stdio", domains: ["cloud-integration"] });
    logger.warn("sap.circuit", { domain: "cloud-integration", clientSecret: "secret-marker" });
    logger.error("http.error", { message: "Authorization: Bearer token-marker-123" });
    logger.info("tool.call", { toolName: "sap_cpi_query_entities" });
    logger.debug("sap.request", { method: "GET" });
    await client.ping();
    await client.close();
    await server.close();

    const source = { logger: "sap-integration-suite" };
    expect(received).toEqual([
      {
        ...source,
        level: "info",
        data: { event: "server.connected", transport: "stdio", domains: ["cloud-integration"] },
      },
      {
        ...source,
        level: "warning",
        data: { event: "sap.circuit", domain: "cloud-integration", clientSecret: "[REDACTED]" },
      },
      { ...source, level: "error", data: { event: "http.error", message: "Authorization: Bearer [REDACTED]" } },
    ]);
    // Every record, forwarded or not, is written to the log.
    expect(written).toHaveLength(6);
  });
});

describe("audit records", () => {
  it("records write and destructive calls with subject, target identifiers and outcome, but no payload", async () => {
    const out = captureStderr();
    try {
      h = await connectHarness();
      await h.client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "delete", packageId: "PKG_42" } });
      await h.client.callTool({
        name: "sap_em_publish_message",
        arguments: { destinationType: "topic", destination: "a/b", payload: { secretPayload: "do-not-log" } },
      });
      await h.client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "PKG_42" } });
    } finally {
      out.restore();
    }
    const audits = out.records().filter((r) => r["event"] === "audit");
    expect(audits).toHaveLength(2);
    expect(audits[0]).toMatchObject({
      subject: "unauthenticated",
      toolName: "sap_cpi_manage_package",
      action: "delete",
      access: "destructive",
      targets: { packageId: "PKG_42" },
      outcome: "success",
    });
    expect(audits[1]).toMatchObject({
      toolName: "sap_em_publish_message",
      access: "write",
      targets: { destinationType: "topic", destination: "a/b" },
    });
    expect(out.lines.join("\n")).not.toContain("do-not-log");
  });

  it("keeps the line short when a caller sends long IDs", async () => {
    const out = captureStderr();
    const long = "x".repeat(100_000);
    try {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, LOG_LEVEL: "info" });
      const args = { action: "create", name: "acme", sourceApplicationInstanceIds: [long, "erp"] };
      await h.client.callTool({ name: "sap_ia_manage_request", arguments: args });
      await h.client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "get", packageId: long } });
    } finally {
      out.restore();
    }
    const events = (name: string) => out.records().filter((r) => r["event"] === name);
    const ids = [`${"x".repeat(200)}…`, "erp"];
    expect(events("audit")).toMatchObject([{ targets: { name: "acme", sourceApplicationInstanceIds: ids } }]);
    const read = { toolName: "sap_cpi_manage_package", status: 200, shortened: true };
    expect(events("sap.request").at(-1)).toMatchObject(read);
    expect(Math.max(...out.lines.map((line) => Buffer.byteLength(line)))).toBeLessThan(16_000);
  });

  it("records calls denied by the read-only profile", async () => {
    const out = captureStderr();
    try {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_TOOL_PROFILE: "read-only", LOG_LEVEL: "error" });
      await h.client.callTool({ name: "sap_em_manage_queue", arguments: { action: "purge", queueName: "Q1" } });
    } finally {
      out.restore();
    }
    const audits = out.records().filter((r) => r["event"] === "audit");
    expect(audits).toEqual([
      expect.objectContaining({
        toolName: "sap_em_manage_queue",
        outcome: "denied",
        errorCode: "FORBIDDEN_BY_PROFILE",
      }),
    ]);
  });
});

describe("correlation", () => {
  it("sends X-Correlation-ID with the session reference and JSON-RPC request id", async () => {
    h = await connectHarness();
    await h.client.callTool({ name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages" } });
    const api = h.recorder.calls.filter((c) => c.kind === "api");
    expect(api[0]?.correlationId).toMatch(/^(local|[0-9a-f]{16})\.\d+$/);
  });
});

describe("metrics", () => {
  it("exposes tool, upstream and refresh metrics in Prometheus format on a separate listener", async () => {
    // SAP is stubbed through the runtime only; the global fetch below talks to the loopback listener.
    const recorder = createFetchRecorder();
    const runtime = createRuntime(
      parseEnvConfig({ SAP_CPI_URL: "https://cpi.example.test", MCP_METRICS_PORT: "0", LOG_LEVEL: "error" }),
      {
        fetch: recorder.fetchImpl,
      },
    );
    runtime.instruments.toolCalls.inc({
      tool: "sap_cpi_query_entities",
      domain: "cloud-integration",
      outcome: "success",
    });
    await runtime.domain("cloud-integration")?.client.get("/api/v1/IntegrationPackages");
    const server = await startMetricsServer(runtime);
    try {
      const address = server?.address();
      const port = typeof address === "object" && address ? address.port : 0;
      const body = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
      expect(body).toContain(
        'mcp_tool_calls_total{tool="sap_cpi_query_entities",domain="cloud-integration",outcome="success"} 1',
      );
      expect(body).toContain('sap_upstream_requests_total{domain="cloud-integration",method="GET",status="2xx"} 1');
      expect(body).toMatch(
        /sap_upstream_request_duration_seconds_bucket\{domain="cloud-integration",method="GET",le="\+Inf"\} 1/,
      );
      expect(body).toContain("process_resident_memory_bytes");
      const status = (await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as {
        status: string;
        domains: unknown[];
      };
      expect(status).toMatchObject({ status: "ready", domains: [{ domain: "cloud-integration", circuit: "closed" }] });
    } finally {
      server?.close();
    }
  });

  it("answers an address that can't be parsed on the separate listener as well", async () => {
    const server = await startMetricsServer(
      createRuntime(parseEnvConfig({ MCP_METRICS_PORT: "0", LOG_LEVEL: "error" })),
    );
    try {
      const { port } = server?.address() as AddressInfo;
      // `fetch` would put the address in order.
      const statusOf = async (path: string) => {
        const [response] = (await once(request({ host: "127.0.0.1", port, path }).end(), "response")) as [
          IncomingMessage,
        ];
        response.resume();
        return response.statusCode;
      };
      for (const path of ["//", "http://[", "http://", "*", "/%"]) expect(await statusOf(path), path).toBe(404);
      expect(await statusOf("/livez?x=//")).toBe(200);
    } finally {
      server?.close();
    }
  });

  it("names the server's version and its deployment in one info metric", () => {
    const info = (env: Record<string, string>) =>
      createRuntime(parseEnvConfig({ ...env, MCP_METRICS_PORT: "0" }))
        .metrics.render()
        .split("\n")
        .filter((line) => line.startsWith("mcp_server_info"));
    const version = packageVersion();
    expect(
      info({ SAP_CPI_URL: "https://acme-test.example.test/api/v1", MCP_CUSTOMER: "acme", MCP_LANDSCAPE: "test" }),
    ).toEqual([
      `mcp_server_info{version="${version}",customer="acme",tenant="acme-test.example.test",landscape="test"} 1`,
    ]);
    // Prometheus reads an empty label as one that isn't there.
    expect(info({})).toEqual([`mcp_server_info{version="${version}",customer="",tenant="",landscape=""} 1`]);
  });

  it("is a no-op unless configured", () => {
    const runtime = createRuntime(parseEnvConfig({}));
    expect(runtime.metrics.enabled).toBe(false);
    expect(runtime.metrics.render()).toBe("");
  });

  it("reports a domain that failed to register as degraded and keeps the others working", async () => {
    const runtime = createRuntime(
      parseEnvConfig({ SAP_CPI_URL: "https://cpi.example.test", SAP_EM_URL: "https://em.example.test" }),
      { logger: createLogger({ level: "error", sink: () => undefined }) },
    );
    expect(readiness(runtime).status).toBe("ready");
    // Simulate a domain module that cannot be loaded.
    const broken = runtime.domains[1];
    if (!broken) throw new Error("expected two domains");
    Object.assign(broken, { entry: { ...broken.entry, module: "DoesNotExist" } });
    const registered = await registerActiveDomains(
      new McpServer({ name: "test", version: "1.0.0" }),
      runtime,
      DEFAULT_TOOL_POLICY,
      () => undefined,
    );
    expect(registered).toHaveLength(1);
    expect(readiness(runtime)).toMatchObject({
      status: "degraded",
      domains: [
        { domain: "cloud-integration", circuit: "closed", registration: "ok" },
        { domain: "event-mesh", circuit: "closed", registration: "failed" },
      ],
    });
  });

  it("reports draining in readiness", () => {
    const runtime = createRuntime(parseEnvConfig({ SAP_CPI_URL: "https://cpi.example.test" }));
    expect(readiness(runtime).status).toBe("ready");
    runtime.lifecycle.draining = true;
    expect(readiness(runtime).status).toBe("draining");
  });
});

describe("tracing", () => {
  it("links a tool span, its upstream child span and the caller's trace context", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    trace.setGlobalTracerProvider(provider);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    try {
      h = await connectHarness();
      const callerTrace = "4bf92f3577b34da6a3ce929d0e0e4736";
      await h.client.callTool({
        name: "sap_cpi_query_entities",
        arguments: { entity: "IntegrationPackages", top: 5 },
        _meta: { traceparent: `00-${callerTrace}-00f067aa0ba902b7-01` },
      });
      await provider.forceFlush();
      const spans = exporter.getFinishedSpans();
      // OpenTelemetry MCP conventions: "{mcp.method.name} {gen_ai.tool.name}".
      const tool = spans.find((s) => s.name === "tools/call sap_cpi_query_entities");
      const upstream = spans.find((s) => s.name === "SAP GET");
      expect(tool).toBeDefined();
      expect(upstream).toBeDefined();
      expect(tool?.spanContext().traceId).toBe(callerTrace);
      expect(upstream?.spanContext().traceId).toBe(callerTrace);
      expect(upstream?.parentSpanContext?.spanId).toBe(tool?.spanContext().spanId);
      expect(tool?.attributes).toMatchObject({
        "mcp.method.name": "tools/call",
        "gen_ai.tool.name": "sap_cpi_query_entities",
        "gen_ai.operation.name": "execute_tool",
        "jsonrpc.request.id": expect.any(String) as unknown,
        "mcp.tool.outcome": "success",
      });
      expect(tool?.attributes["error.type"]).toBeUndefined();
      expect(upstream?.attributes["http.response.status_code"]).toBe(200);
      // OpenTelemetry HTTP client conventions: host and port, path and query are separate
      // attributes; query values stay masked.
      expect(upstream?.attributes["server.address"]).not.toContain(":");
      expect(upstream?.attributes["server.port"]).toBe(443);
      expect(upstream?.attributes["url.path"]).toMatch(/^\/[^?]*\/IntegrationPackages$/);
      expect(upstream?.attributes["url.query"]).toMatch(/^[$\w]+=…(&[$\w]+=…)*$/);
      expect(String(upstream?.attributes["url.query"])).not.toContain("5");
      const sent = h.recorder.calls.find((c) => c.kind === "api");
      expect(sent?.traceparent).toContain(callerTrace);
      expect(sent?.traceparent).toContain(upstream?.spanContext().spanId ?? "missing");
    } finally {
      trace.disable();
      context.disable();
      propagation.disable();
      manager.disable();
      await provider.shutdown();
    }
  });

  it("marks a failed tool call with error.type and an error status", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
    const manager = new AsyncLocalStorageContextManager().enable();
    context.setGlobalContextManager(manager);
    trace.setGlobalTracerProvider(provider);
    try {
      h = await connectHarness();
      h.recorder.respondWith(() => new Response(JSON.stringify({ error: { message: "missing" } }), { status: 404 }));
      const result = await h.client.callTool({
        name: "sap_cpi_get_entity",
        arguments: { entity: "IntegrationPackages", id: "P404" },
      });
      expect(result.isError).toBe(true);
      await provider.forceFlush();
      const tool = exporter.getFinishedSpans().find((s) => s.name === "tools/call sap_cpi_get_entity");
      expect(tool?.attributes["error.type"]).toBe("UPSTREAM_NOT_FOUND");
      expect(tool?.attributes["mcp.tool.outcome"]).toBe("error");
      expect(tool?.status.code).toBe(SpanStatusCode.ERROR);
    } finally {
      trace.disable();
      context.disable();
      manager.disable();
      await provider.shutdown();
    }
  });
});

describe("SDK diagnostics", () => {
  it("go to the structured log on stderr, never to the console", async () => {
    const consoleCalls: string[] = [];
    const spies = (["debug", "log", "info", "warn", "error"] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => void consoleCalls.push(method)),
    );
    const written: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const logger = createLogger({ level: "debug", sink: (line) => void written.push(line) });
      const sink = sdkDiagnostics(logger);
      sink.debug("probe", { n: 1 });
      sink.warn("careful", new Error("boom"));

      // Every server of this package hands the sink to the SDK. The SDK warns about a tool name
      // outside the MCP naming rules when the tool is registered.
      const runtime = createRuntime(parseEnvConfig({ SAP_CPI_URL: "https://cpi.example.test" }), { logger });
      const server = await createServer({ runtime });
      server.registerTool("not a valid name!", { description: "d" }, () => ({ content: [] }));
      await server.close();
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      for (const spy of spies) spy.mockRestore();
    }
    expect(consoleCalls).toEqual([]);
    const records = written.map((line) => JSON.parse(line) as Record<string, unknown>);
    const diagnostics = records.filter((r) => r["event"] === "sdk.diagnostic");
    expect(diagnostics.slice(0, 2)).toEqual([
      expect.objectContaining({ level: "debug", message: 'probe {"n":1}' }),
      expect.objectContaining({ level: "warn", message: "careful boom" }),
    ]);
    expect(diagnostics.some((r) => String(r["message"]).includes("not a valid name!"))).toBe(true);
  });
});
