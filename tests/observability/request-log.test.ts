/**
 * tests/observability/request-log.test.ts
 *
 * Audit trail from a tool call to SAP: every SAP request is logged with the caller, the tool and the
 * correlation and trace ids of its call, and carries X-Correlation-ID and a W3C traceparent, so one
 * call can be followed from the client through this server's logs into SAP's.
 */

import { describe, it, expect, afterEach } from "vitest";
import type { Span } from "@opentelemetry/api";
import { connectHarness, CHARACTERIZATION_ENV, type ConnectedHarness } from "../characterization/harness.js";
import { captureStderr, type CapturedStderr } from "../support/capture-stderr.js";
import { traceContextOf } from "../../src/core/tracing.js";

let h: ConnectedHarness | undefined;
let out: CapturedStderr | undefined;

afterEach(async () => {
  out?.restore();
  out = undefined;
  await h?.close();
  h = undefined;
});

const ENV = { ...CHARACTERIZATION_ENV, LOG_LEVEL: "info" };
const CALLER = {
  token: "caller-access-token-value",
  clientId: "agent-app",
  scopes: ["sap.destructive"],
  extra: { subject: "alice@example.test" },
};
const TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const SECRETS = ["caller-access-token-value", "stub-access-token", "cpi-secret-value", "stub-csrf-token"];

const getPackage = (meta?: Record<string, unknown>) => ({
  name: "sap_cpi_manage_package",
  arguments: { action: "get", packageId: "P1" },
  ...(meta ? { _meta: meta } : {}),
});

async function start(options: Parameters<typeof connectHarness>[1] = {}, env: Record<string, string> = ENV) {
  h = await connectHarness(env, options);
  out = captureStderr();
  return h;
}

const apiCalls = () => h!.recorder.calls.filter((c) => c.kind === "api");

describe("request log", () => {
  it("writes one record per SAP request with the tool, the caller and the ids of the call", async () => {
    await start({ authInfo: CALLER, serverOptions: { enforceScopes: true } });
    await h!.client.callTool({
      name: "sap_cpi_query_entities",
      arguments: { entity: "IntegrationPackages", filter: "Name eq 'confidential-filter-value'" },
    });
    out!.restore();

    const [call] = out!.events("tool.call");
    const requests = out!.events("sap.request");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      level: "info",
      domain: "cloud-integration",
      toolName: "sap_cpi_query_entities",
      subject: "alice@example.test",
      clientId: "agent-app",
      method: "GET",
      path: "/api/v1/IntegrationPackages?$filter=…",
      status: 200,
      attempt: 1,
    });
    expect(typeof requests[0]?.["durationMs"]).toBe("number");
    // The same ids are on the tool call record and on the request sent to SAP.
    expect(requests[0]?.["correlationId"]).toBe(call?.["correlationId"]);
    expect(requests[0]?.["traceId"]).toBe(call?.["traceId"]);
    expect(call).toMatchObject({ subject: "alice@example.test", clientId: "agent-app" });
    expect(apiCalls()[0]?.correlationId).toBe(call?.["correlationId"]);
    expect(apiCalls()[0]?.traceparent).toContain(String(call?.["traceId"]));

    const text = out!.lines.join("\n");
    expect(text).not.toContain("confidential-filter-value");
    for (const secret of SECRETS) expect(text).not.toContain(secret);
  });

  it("names an unauthenticated caller as such and omits the client application", async () => {
    await start();
    await h!.client.callTool(getPackage());
    out!.restore();
    const [request] = out!.events("sap.request");
    expect(request).toMatchObject({ subject: "unauthenticated", toolName: "sap_cpi_manage_package" });
    expect(request).not.toHaveProperty("clientId");
  });

  it("logs every attempt of a retried request, failures at warn", async () => {
    await start({}, { ...ENV, SAP_RETRY_BASE_DELAY_MS: "1", SAP_RETRY_MAX_DELAY_MS: "2" });
    let attempts = 0;
    h!.recorder.respondWith(() =>
      ++attempts === 1 ? new Response("unavailable", { status: 503 }) : Response.json({ d: { Id: "P1" } }),
    );
    await h!.client.callTool(getPackage());
    out!.restore();
    const requests = out!.events("sap.request");
    expect(requests.map((r) => [r["level"], r["status"], r["attempt"]])).toEqual([
      ["warn", 503, 1],
      ["info", 200, 2],
    ]);
    expect(new Set(requests.map((r) => r["correlationId"])).size).toBe(1);
  });

  it("covers the requests of the export tool", async () => {
    await start({ authInfo: CALLER, serverOptions: { enforceScopes: true } });
    await h!.client.callTool({
      name: "sap_export_get",
      arguments: { domain: "cloud-integration", path: "/api/v1/IntegrationPackages" },
    });
    out!.restore();
    const [call] = out!.events("tool.call");
    expect(out!.events("sap.request")).toEqual([
      expect.objectContaining({
        toolName: "sap_export_get",
        subject: "alice@example.test",
        correlationId: call?.["correlationId"],
        traceId: call?.["traceId"],
      }),
    ]);
    expect(apiCalls()[0]?.correlationId).toBe(call?.["correlationId"]);
  });

  it("covers resource reads, with the resource in place of the tool", async () => {
    await start({ authInfo: CALLER, serverOptions: { enforceScopes: true } });
    await h!.client.readResource({ uri: "sap://cpi/packages", _meta: { traceparent: TRACEPARENT } });
    out!.restore();
    const requests = out!.events("sap.request");
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request).toMatchObject({
        resource: "sap://cpi/packages",
        subject: "alice@example.test",
        clientId: "agent-app",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      });
      expect(request["correlationId"]).toMatch(/^local\.\d+$/);
      expect(request).not.toHaveProperty("toolName");
    }
    for (const call of apiCalls()) {
      expect(call.correlationId).toBe(requests[0]?.["correlationId"]);
      expect(call.traceparent).toBe(TRACEPARENT);
    }
  });

  it("puts the caller and the ids on audit records", async () => {
    await start({ authInfo: CALLER, serverOptions: { enforceScopes: true } });
    await h!.client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "delete", packageId: "P1" } });
    out!.restore();
    const [call] = out!.events("tool.call");
    expect(out!.events("audit")).toEqual([
      expect.objectContaining({
        subject: "alice@example.test",
        clientId: "agent-app",
        toolName: "sap_cpi_manage_package",
        action: "delete",
        outcome: "success",
        correlationId: call?.["correlationId"],
        traceId: call?.["traceId"],
      }),
    ]);
  });
});

describe("trace context", () => {
  it("passes the caller's traceparent on to SAP unchanged and logs its trace id", async () => {
    await start();
    await h!.client.callTool(getPackage({ traceparent: TRACEPARENT }));
    out!.restore();
    expect(apiCalls()[0]?.traceparent).toBe(TRACEPARENT);
    expect(out!.events("sap.request")[0]?.["traceId"]).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(out!.events("tool.call")[0]?.["traceId"]).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
  });

  it.each([
    ["no trace context", undefined],
    ["a malformed traceparent", { traceparent: "not-a-traceparent" }],
    ["an all-zero trace id", { traceparent: `00-${"0".repeat(32)}-00f067aa0ba902b7-01` }],
  ])("starts a trace when the caller sends %s", async (_label, meta) => {
    await start();
    await h!.client.callTool(getPackage(meta));
    await h!.client.callTool(getPackage(meta));
    out!.restore();
    const sent = apiCalls().map((c) => c.traceparent ?? "");
    expect(sent).toHaveLength(2);
    for (const value of sent) expect(value).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    // One trace per call.
    expect(sent[0]).not.toBe(sent[1]);
    const logged = out!.events("sap.request").map((r) => r["traceId"]);
    expect(logged).toEqual(sent.map((value) => value.split("-")[1]));
  });

  it("leaves propagation to a registered tracing SDK", () => {
    const span = {
      spanContext: () => ({ traceId: "a".repeat(32), spanId: "b".repeat(16), traceFlags: 1 }),
    } as unknown as Span;
    expect(traceContextOf(span, { traceparent: TRACEPARENT })).toEqual({ traceId: "a".repeat(32) });
  });
});
