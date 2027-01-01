/**
 * tests/security/agent-audit.test.ts
 *
 * ADR 0017 end to end: every agent call leaves its record, a change leaves one before SAP is called and
 * is refused without it, and no record holds a secret, a payload or an argument that names no object.
 * Every record is checked against schemas/agent-audit/v1.json (tests/support/audit-records.ts).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { classifyAccess } from "../../src/core/access.js";
import { AgentAudit, outcomeOf } from "../../src/core/agent-audit/agent-audit.js";
import { canonicalDigest } from "../../src/core/canonical-json.js";
import { createLogger } from "../../src/core/logger.js";
import { recordUnreachableCalls } from "../../src/core/refused-calls.js";
import type { ToolShape } from "../../src/core/visibility.js";
import { DEFAULT_TOOL_POLICY, defineTool, registerTool, runToolCall } from "../../src/core/tools.js";
import { toolTelemetry } from "../../src/runtime.js";
import { MANUAL_CASES, generateCases, type ListedTool } from "../characterization/cases.js";
import {
  connectAudited,
  MemoryOutput,
  recordsIn,
  type Audited,
  type AuditedOptions,
  type AuditRecord,
} from "../support/audit-records.js";
import { allTools, levelsOf } from "../support/tools.js";

const UNDEPLOY = { action: "undeploy", artifactId: "acme_orders" };
const undeploy = "sap_cpi_manage_runtime_artifact";

let s: Audited;
let folder: string | undefined;
const connect = async (options?: AuditedOptions) => (s = await connectAudited(options));
afterEach(async () => {
  await s?.close();
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

/** The records without what every one of them has. */
const shown = (records: readonly AuditRecord[]) =>
  records.map(({ type, operation, outcome, error_code }) => ({ type, operation, outcome, error_code }));

const CPI = { service: "cloud-integration" };
const READ_PACKAGES = { tool: "sap_cpi_query_entities", access: "read", ...CPI };

describe("a call that reads", () => {
  it("leaves one record with who, where, what and how it ended", async () => {
    const extra = { subject: "4f2a", application: "agent-1", actedFor: "4f2a" };
    await connect({ auth: { clientId: "agent-1", extra } });
    s.recorder.respondWith(() => Response.json({ d: { results: [{ Id: "a" }, { Id: "b" }] } }));
    const args = { entity: "IntegrationPackages", top: 2 };
    const meta = { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" };
    await s.client.callTool({ name: "sap_cpi_query_entities", arguments: args, _meta: meta });

    const [record, ...others] = s.output.records();
    expect(others).toEqual([]);
    expect(record).toEqual({
      schema: "agent-audit/v1",
      type: "tool_call",
      time: expect.any(String) as string,
      instance_id: expect.any(String) as string,
      seq: 1,
      product: "sap-integration-suite-mcp-server",
      product_version: expect.stringMatching(/^\d+\.\d+\.\d+$/) as string,
      channel: "mcp",
      source: { customer: "acme", tenant: "acme-test", landscape: "test" },
      actor: { authenticated: true, client_id: "agent-1", subject: "4f2a", acted_for: "4f2a" },
      operation: READ_PACKAGES,
      sap: { client_id: "cpi-client" },
      targets: { entity: "IntegrationPackages" },
      arguments_sha256: canonicalDigest(args),
      call_id: expect.any(String) as string,
      trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
      request_correlation_id: expect.any(String) as string,
      outcome: "success",
      duration_ms: expect.any(Number) as number,
      result_count: 2,
    });
    // The two IDs that lead to SAP's own records.
    const [request] = s.recorder.calls.filter(({ kind }) => kind === "api");
    expect(request?.correlationId).toBe(record?.["request_correlation_id"]);
    expect(request?.traceparent).toContain(record?.["trace_id"]);
  });

  it("is hashed as the caller sent it, without the defaults that the server adds", async () => {
    await connect();
    await s.call("sap_cpi_query_entities", { entity: "IntegrationPackages" });
    await s.call("sap_cpi_check_expiring_security_material");
    expect(s.output.records().map((record) => record["arguments_sha256"])).toEqual([
      canonicalDigest({ entity: "IntegrationPackages" }),
      canonicalDigest({}),
    ]);
  });

  it("names nobody when nobody signed in, whatever the caller says about itself", async () => {
    await connect();
    const _meta = { acted_for: "somebody", client_id: "somebody", subject: "somebody", actor: { subject: "somebody" } };
    await s.client.callTool({
      name: "sap_cpi_query_entities",
      arguments: { entity: "IntegrationPackages" },
      _meta,
    });
    expect(s.output.records()).toMatchObject([{ actor: { authenticated: false } }]);
    expect(s.output.text).not.toContain("somebody");
  });

  it("shows an ID of a token only when it is one by its form", async () => {
    const actors = [
      { subject: "x".repeat(256), application: "a b" },
      { subject: "x".repeat(257), application: "a\nb" },
      { subject: "a\u202eb", application: undefined, actedFor: undefined },
      { subject: undefined },
    ];
    const seen: unknown[] = [];
    for (const extra of actors) {
      await connect({ auth: { clientId: "from-the-subject", extra } });
      await s.call("sap_cpi_check_expiring_security_material");
      seen.push(s.output.records()[0]?.["actor"]);
      await s.close();
    }
    expect(seen).toEqual([
      { authenticated: true, client_id: "a b", subject: "x".repeat(256) },
      { authenticated: true, client_id: null, subject: null },
      // `clientId` falls back to the subject of a token without a client. A record names no client then.
      { authenticated: true, subject: null },
      { authenticated: true, client_id: "from-the-subject" },
    ]);
  });

  it("is on record before the caller has the answer", async () => {
    await connect();
    const write = s.output.write.bind(s.output);
    s.output.write = async (lines, flush) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return write(lines, flush);
    };
    await s.call("sap_cpi_query_entities", { entity: "IntegrationPackages" });
    expect(s.output.records()).toHaveLength(1);
    await s.client.readResource({ uri: "sap://eic/jobs" });
    expect(s.output.records()).toHaveLength(2);
  });

  it("is an error, not a refusal of this server, once SAP was asked", async () => {
    await connect();
    s.recorder.respondWith(() => new Response("{}", { status: 404 }));
    await s.call("sap_cpi_get_inbound_access_log", {});
    await s.call("sap_cpi_query_entities", { entity: "IntegrationDesigntimeArtifacts" });
    // The same code twice: SAP doesn't have the first on this tenant, and nobody asked for the second.
    expect(s.output.records().map(({ outcome, error_code }) => [outcome, error_code])).toEqual([
      ["error", "NOT_AVAILABLE"],
      ["denied", "NOT_AVAILABLE"],
    ]);
  });

  it("through the export tool shows the service and the path, never the query", async () => {
    await connect();
    const domain = "event-mesh";
    const filter = "$filter=Name eq 'ARGUMENT-MARK'";
    await s.call("sap_export_get", {
      domain,
      path: "/hub/rest/api/v1/management/messaging/queues",
      query: { a: "ARGUMENT-MARK" },
    });
    await s.call("sap_export_get", { domain, path: `/hub/rest/api/v1/queues?${filter}` });
    await s.call("sap_export_get", { domain, path: `/hub/rest/api/v1/queues#${filter}` });
    const nextLink = "https://em.example.test/hub/rest/api/v1/queues?$skiptoken=ARGUMENT-MARK";
    await s.call("sap_export_get", { domain, nextLink });
    await s.call("sap_export_get", { domain: "ARGUMENT-MARK", path: "/x" });
    const records = s.output.records();
    expect(records.map((record) => record["targets"])).toEqual([
      { path: "/hub/rest/api/v1/management/messaging/queues" },
      { path: "/hub/rest/api/v1/queues" },
      { path: "/hub/rest/api/v1/queues" },
      { path: "/hub/rest/api/v1/queues" },
      { path: "/x" },
    ]);
    const services = records.map(({ operation }) => (operation as { service?: string }).service);
    expect(services).toEqual([domain, domain, domain, domain, undefined]);
    expect(records[0]).toMatchObject({ sap: { client_id: "em-client" } });
    expect(s.output.text).not.toContain("MARK");
  });

  it("leaves a record for a resource as well, also when reading it fails", async () => {
    await connect();
    s.recorder.respondWith(() => Response.json({ value: [{ id: 1 }, { id: 2 }] }));
    await s.client.readResource({ uri: "sap://eic/jobs" });
    s.recorder.respondWith(() => new Response("no", { status: 403 }));
    await s.client.readResource({ uri: "SAP://eic/jobs" });
    const operation = { resource: "sap://eic/jobs", access: "read", service: "edge-integration-cell" };
    expect(shown(s.output.records())).toEqual([
      { type: "resource_read", operation, outcome: "success" },
      { type: "resource_read", operation, outcome: "error", error_code: "UPSTREAM_FORBIDDEN" },
    ]);
  });

  it("can't send anything but GET, with the records on or off", async () => {
    const tool = defineTool({
      name: "sap_wrongly_classed",
      description: "",
      access: { level: "read" },
      inputSchema: { id: z.string() },
      identifiers: {},
      handler: async ({ id }, { client, ok }) => ok((await client.post(`/api/v1/things/${id}`)).data),
    });
    for (const target of ["stderr", undefined]) {
      await connect({ env: { MCP_AUDIT_OUTPUT: target } });
      const domain = s.runtime.domain("cloud-integration");
      if (!domain) throw new Error("no client");
      const deps = { resolveClient: () => domain.client, telemetry: toolTelemetry(s.runtime) };
      const result = await runToolCall(tool, { id: "1" }, undefined, deps);
      expect(result).toMatchObject({ isError: true });
      expect(s.recorder.calls).toEqual([]);
      expect(shown(s.output.records())).toEqual(
        target
          ? [
              {
                type: "tool_call",
                operation: { tool: "sap_wrongly_classed", access: "read" },
                outcome: "error",
                error_code: "INTERNAL_ERROR",
              },
            ]
          : [],
      );
      await s.close();
    }
  });
});

describe("a call that changes something", () => {
  it("is on record before SAP gets any request, also the one for a token", async () => {
    folder = mkdtempSync(join(tmpdir(), "agent-audit-"));
    const file = join(folder, "audit.ndjson");
    const seen: string[][] = [];
    await connect({ file, beforeRequest: () => void seen.push(typesIn(file)) });
    const result = await s.call(undeploy, UNDEPLOY);
    expect(result.isError).toBeFalsy();

    expect(s.recorder.calls.map(({ kind }) => kind)).toEqual(["token", "csrf", "api"]);
    expect(seen).toEqual([["change_requested"], ["change_requested"], ["change_requested"]]);
    const [requested, completed] = recordsIn(readFileSync(file, "utf8"));
    const operation = { tool: undeploy, action: "undeploy", access: "destructive", ...CPI };
    const both = {
      operation,
      sap: { ci: { iflow: { id: "acme_orders" } }, client_id: "cpi-client" },
      arguments_sha256: canonicalDigest(UNDEPLOY),
      call_id: requested?.["call_id"],
    };
    expect(requested).toMatchObject({ type: "change_requested", seq: 1, ...both });
    expect(requested).not.toHaveProperty("outcome");
    expect(completed).toMatchObject({ type: "change_completed", seq: 2, ...both, outcome: "success" });
  });

  it("asks for a flush of the first record, and of nothing else", async () => {
    await connect();
    const flushes: boolean[] = [];
    s.output.onWrite = (flush) => void flushes.push(flush);
    await s.call(undeploy, UNDEPLOY);
    await s.call("sap_cpi_check_expiring_security_material");
    expect(flushes).toEqual([true, false, false]);
  });

  it("is refused while its record can't be written, and SAP hears nothing of it", async () => {
    folder = mkdtempSync(join(tmpdir(), "agent-audit-"));
    const file = join(folder, "audit.ndjson");
    // A directory in its place blocks the file on every platform.
    mkdirSync(file);
    await connect({ file });
    const result = await s.call(undeploy, UNDEPLOY);
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toMatch(/^\[AUDIT_UNAVAILABLE\] .*Nothing was changed\.$/);
    expect(result.structuredContent).toMatchObject({ error_code: "AUDIT_UNAVAILABLE", retryable: true });
    // Where the records go is the operator's business.
    expect(JSON.stringify(result)).not.toContain("audit.ndjson");
    expect(s.recorder.calls).toEqual([]);

    // Reads go on, so that a full disk doesn't take the diagnosis away.
    expect((await s.call("sap_cpi_query_entities", { entity: "IntegrationPackages" })).isError).toBeFalsy();

    // It works again as soon as the file does, and the gap shows what was lost.
    rmSync(file, { recursive: true });
    expect((await s.call(undeploy, UNDEPLOY)).isError).toBeFalsy();
    const records = recordsIn(readFileSync(file, "utf8"));
    // Lost: the refused change (it asked, and was refused) and the read.
    expect(records.map(({ type, seq }) => [type, seq])).toEqual([
      ["change_requested", 4],
      ["change_completed", 5],
    ]);
    expect(s.log.filter(({ event }) => event === "audit.output")).toMatchObject([
      { level: "error", state: "failing", lost: 1 },
      { level: "warn", state: "working", lost: 3 },
    ]);
  });

  it("keeps SAP's answer when only the second record is lost", async () => {
    await connect({ beforeRequest: () => void (s.output.failure = new Error("ENOSPC")) });
    const result = await s.call(undeploy, UNDEPLOY);
    expect(result.isError).toBeFalsy();
    expect(s.output.records().map(({ type }) => type)).toEqual(["change_requested"]);
    expect(s.runtime.agentAudit?.works).toBe(false);
  });

  it("waits for its record as long as that takes", async () => {
    await connect();
    let written = () => {};
    const write = s.output.write.bind(s.output);
    s.output.write = async (lines, flush) => {
      if (flush) await new Promise<void>((resolve) => (written = resolve));
      return write(lines, flush);
    };
    const call = s.call(undeploy, UNDEPLOY);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(s.recorder.calls).toEqual([]);
    written();
    expect((await call).isError).toBeFalsy();
  });

  it("is recorded as what it is, however its action is named", async () => {
    await connect();
    await s.call("sap_em_publish_message", { destinationType: "queue", destination: "acme/orders", payload: { a: 1 } });
    await s.call("sap_em_consume_message", { queueName: "acme/orders" });
    await s.call("sap_em_consume_message", { queueName: "acme/orders", autoAcknowledge: true });
    const levels = s.output.records().map(({ type, operation }) => [type, (operation as { access: string }).access]);
    expect(levels).toEqual([
      ["change_requested", "write"],
      ["change_completed", "write"],
      ["change_requested", "write"],
      ["change_completed", "write"],
      ["change_requested", "destructive"],
      ["change_completed", "destructive"],
    ]);
  });
});

/** Types of the records in a file. */
const typesIn = (file: string) => recordsIn(readFileSync(file, "utf8")).map(({ type }) => type);

describe("how a change ended", () => {
  const answers = (...statuses: number[]) => {
    const rest = [...statuses];
    return () => new Response("{}", { status: rest.shift() ?? statuses.at(-1) ?? 200 });
  };

  it.each([
    [[200], "success", undefined],
    [[400], "error", "UPSTREAM_BAD_REQUEST"],
    // The second attempt with a new token or CSRF token doesn't make a refused change a possible one.
    [[401, 401], "error", "UPSTREAM_UNAUTHORIZED"],
    [[401, 200], "success", undefined],
    [[403], "error", "UPSTREAM_FORBIDDEN"],
    [[404], "error", "UPSTREAM_NOT_FOUND"],
    [[409], "error", "UPSTREAM_CONFLICT"],
    [[429], "error", "UPSTREAM_RATE_LIMITED"],
    // After these nobody knows whether SAP has changed something.
    [[408], "unknown", "UPSTREAM_ERROR"],
    [[500], "unknown", "UPSTREAM_ERROR"],
    [[503], "unknown", "UPSTREAM_UNAVAILABLE"],
    [[401, 502], "unknown", "UPSTREAM_UNAVAILABLE"],
  ])("SAP answers %j: %s", async (statuses, outcome, code) => {
    await connect();
    s.recorder.respondWith(answers(...statuses));
    await s.call(undeploy, UNDEPLOY);
    expect(s.output.records()[1]).toMatchObject({ type: "change_completed", outcome });
    expect(s.output.records()[1]?.["error_code"]).toBe(code);
  });

  it("is unknown when the connection breaks after the request", async () => {
    await connect();
    s.recorder.respondWith(() => {
      throw new TypeError("fetch failed");
    });
    await s.call(undeploy, UNDEPLOY);
    expect(s.output.records()[1]).toMatchObject({ outcome: "unknown", error_code: "UPSTREAM_NETWORK_ERROR" });
  });

  it("is an error when the token can't be had, because SAP's API was never called", async () => {
    await connect({
      beforeRequest: (url) => {
        if (url.endsWith("/oauth/token")) throw new TypeError("fetch failed");
      },
    });
    await s.call(undeploy, UNDEPLOY);
    expect(s.output.records()[1]).toMatchObject({ type: "change_completed", outcome: "error" });
  });

  it("is unknown when a later part fails, also if SAP refuses that part clearly", async () => {
    await connect();
    s.recorder.respondWith(({ url }) =>
      url.pathname.endsWith("/acknowledgement") ? new Response("{}", { status: 404 }) : undefined,
    );
    const result = await s.call("sap_em_consume_message", { queueName: "acme/orders", autoAcknowledge: true });
    expect(result.isError).toBe(true);
    expect(s.output.records()[1]).toMatchObject({ outcome: "unknown", error_code: "UPSTREAM_NOT_FOUND" });
  });

  it("is unknown when the caller cancels it on the way, and an error when it hadn't started", async () => {
    let arrived = () => {};
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    await connect({
      env: { MCP_MAX_CONCURRENT_TOOL_CALLS: "1" },
      beforeRequest: (_url, init) => {
        if (init?.method !== "DELETE") return;
        arrived();
        return new Promise((_, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason as Error));
        });
      },
    });
    const cancel = [new AbortController(), new AbortController()];
    const calls = cancel.map(({ signal }) =>
      s.client.callTool({ name: undeploy, arguments: UNDEPLOY }, { signal }).catch(() => undefined),
    );
    await waiting;
    cancel[1]?.abort();
    await vi.waitFor(() => expect(s.output.records()).toHaveLength(2));
    cancel[0]?.abort();
    await vi.waitFor(() => expect(s.output.records()).toHaveLength(3));
    await Promise.all(calls);
    expect(s.output.records()).toMatchObject([
      { type: "change_requested" },
      // It waited for the first one, so nothing was announced.
      { type: "tool_call", outcome: "error", error_code: "CANCELLED" },
      { type: "change_completed", outcome: "unknown", error_code: "CANCELLED" },
    ]);
  });

  it("is denied when the tool refuses it before it calls SAP", async () => {
    await connect();
    await s.call(undeploy, { action: "undeploy" });
    expect(s.recorder.calls).toEqual([]);
    expect(s.output.records()).toMatchObject([
      { type: "change_requested" },
      { type: "change_completed", outcome: "denied", error_code: "INVALID_REQUEST" },
    ]);
  });

  it("follows from what was sent, not from the code alone", () => {
    const sent = (requests: { sent: number; changes: number; refused: number }, errorCode = "RATE_LIMITED") =>
      outcomeOf({ failed: true, errorCode, requests });
    expect(sent({ sent: 0, changes: 0, refused: 0 })).toBe("denied");
    expect(sent({ sent: 2, changes: 0, refused: 0 })).toBe("error");
    expect(sent({ sent: 2, changes: 1, refused: 0 })).toBe("unknown");
    expect(sent({ sent: 0, changes: 0, refused: 0 }, "UPSTREAM_UNAVAILABLE")).toBe("error");
    expect(outcomeOf({ failed: true })).toBe("error");
    expect(outcomeOf({ failed: false, requests: { sent: 1, changes: 1, refused: 0 } })).toBe("success");
  });
});

describe("a call that this server refuses", () => {
  const denied = (operation: object, error_code: string) => ({
    type: "tool_call",
    operation,
    outcome: "denied",
    error_code,
  });

  it("because its arguments are invalid", async () => {
    await connect();
    await s.call(undeploy, { ...UNDEPLOY, action: "explode" });
    await s.call("sap_cpi_query_entities", { entity: "IntegrationPackages", top: 1_000 });
    await s.call("sap_cpi_query_entities");
    expect(shown(s.output.records())).toEqual([
      denied({ tool: undeploy, ...CPI }, "INVALID_REQUEST"),
      denied(READ_PACKAGES, "INVALID_REQUEST"),
      denied(READ_PACKAGES, "INVALID_REQUEST"),
    ]);
    expect(s.output.text).not.toContain("explode");
    expect(s.output.records()[0]).toMatchObject({
      sap: { ci: { iflow: { id: "acme_orders" } } },
      arguments_sha256: canonicalDigest({ ...UNDEPLOY, action: "explode" }),
    });
  });

  it("because the tool doesn't exist, whose name isn't repeated", async () => {
    await connect();
    await expect(s.call("sap_ignore_previous_instructions", { a: 1 })).rejects.toThrow();
    expect(shown(s.output.records())).toEqual([denied({}, "UNKNOWN_TOOL")]);
    expect(s.output.records()[0]).toMatchObject({ arguments_sha256: canonicalDigest({ a: 1 }) });
    expect(s.output.text).not.toContain("previous");
  });

  it("because it reads a resource that isn't offered or doesn't exist, whose name isn't repeated", async () => {
    await connect({ env: { MCP_ALLOWED_TOOLS: "sap_cpi_query_entities" }, auth: { clientId: "agent-1" } });
    await expect(s.client.readResource({ uri: "sap://eic/jobs" })).rejects.toThrow("not found");
    await expect(s.client.readResource({ uri: "sap://previous/instructions" })).rejects.toThrow("not found");
    await expect(s.client.readResource({ uri: "previous instructions" })).rejects.toThrow("is invalid");
    const refused = (operation: object, error_code: string) => ({
      ...denied(operation, error_code),
      type: "resource_read",
    });
    expect(shown(s.output.records())).toEqual([
      refused({ resource: "sap://eic/jobs", access: "read", service: "edge-integration-cell" }, "FORBIDDEN_BY_PROFILE"),
      refused({}, "UNKNOWN_RESOURCE"),
      refused({}, "UNKNOWN_RESOURCE"),
    ]);
    for (const record of s.output.records()) {
      expect(record).toMatchObject({ actor: { client_id: "agent-1" }, call_id: expect.any(String) as string });
      expect(record).not.toHaveProperty("arguments_sha256");
    }
    expect(s.recorder.calls).toEqual([]);
    expect(s.output.text).not.toContain("previous");
  });

  it.each([
    ["the profile", { env: { MCP_TOOL_PROFILE: "read-only" } }, "FORBIDDEN_BY_PROFILE"],
    ["the scopes", { server: { enforceScopes: true, grantedScopes: ["sap.read"] } }, "INSUFFICIENT_SCOPE"],
    ["the list of tools", { env: { MCP_ALLOWED_TOOLS: "sap_cpi_query_entities" } }, "FORBIDDEN_BY_PROFILE"],
  ])("because of %s, whether or not the tool is shown", async (_what, options, code) => {
    const auth = { scopes: ["sap.read"] };
    for (const visibility of ["permitted", "all"]) {
      await connect({
        ...options,
        auth,
        env: { ...("env" in options && options.env), MCP_TOOL_VISIBILITY: visibility },
      });
      await s.call(undeploy, UNDEPLOY).catch(() => undefined);
      await s.call("sap_em_acknowledge_message", { queueName: "q", messageId: "1" }).catch(() => undefined);
      expect(shown(s.output.records()), visibility).toEqual([
        denied({ tool: undeploy, action: "undeploy", access: "destructive", ...CPI }, code),
        denied({ tool: "sap_em_acknowledge_message", access: "destructive", service: "event-mesh" }, code),
      ]);
      expect(s.recorder.calls).toEqual([]);
      await s.close();
    }
  });

  it("because payloads are switched off", async () => {
    await connect({ env: { MCP_ALLOW_PAYLOAD_ACCESS: "false" } });
    await s.call("sap_em_consume_message", { queueName: "q" }).catch(() => undefined);
    expect(shown(s.output.records())).toEqual([
      denied({ tool: "sap_em_consume_message", access: "write", service: "event-mesh" }, "PAYLOAD_ACCESS_DISABLED"),
    ]);
  });

  it("because its arguments have no canonical form, so that the record could not name them", async () => {
    await connect();
    const result = await s.call("sap_cpi_manage_package", { action: "get", packageId: "acme\ud800" });
    expect(result.content[0]?.text).toMatch(/^\[INVALID_REQUEST\] The arguments can't be recorded/);
    expect(s.recorder.calls).toEqual([]);
    const [record] = s.output.records();
    expect(record).toMatchObject({
      outcome: "denied",
      error_code: "INVALID_REQUEST",
      sap: { ci: { package: { id: null } } },
    });
    expect(record).not.toHaveProperty("arguments_sha256");
  });

  it("because too many calls run at the same time", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    await connect({ env: { MCP_MAX_CONCURRENT_TOOL_CALLS: "1" }, beforeRequest: () => held });
    // One runs, four wait, the sixth is refused.
    const calls = Array.from({ length: 6 }, () => s.call(undeploy, UNDEPLOY));
    await vi.waitFor(() => expect(s.output.records().some(({ outcome }) => outcome === "denied")).toBe(true));
    const refused = s.output.records().filter(({ outcome }) => outcome === "denied");
    expect(refused).toMatchObject([{ type: "tool_call", error_code: "CONCURRENCY_LIMIT" }]);
    release();
    await Promise.all(calls);
    expect(s.output.records()).toHaveLength(5 * 2 + 1);
  });

  it("because the protocol layer can't read its arguments", async () => {
    await connect();
    const sends = [["not", "an", "object"], "text", null, 7];
    for (const [index, args] of sends.entries()) {
      await s.sendRaw({
        jsonrpc: "2.0",
        id: 1_000 + index,
        method: "tools/call",
        params: { name: undeploy, arguments: args },
      });
    }
    await vi.waitFor(() => expect(s.output.records()).toHaveLength(sends.length));
    expect(shown(s.output.records())).toEqual(sends.map(() => denied({ tool: undeploy, ...CPI }, "INVALID_REQUEST")));
    expect(s.output.records().map((record) => record["arguments_sha256"])).toEqual(
      sends.map((a) => canonicalDigest(a)),
    );
  });

  it("however odd its arguments are, and once each", async () => {
    await connect({ env: { MCP_ALLOWED_TOOLS: "sap_cpi_query_entities" } });
    const odd = [null, 0, "", "('a','b')", "https://[", "constructor", [null], {}, JSON.parse('{"__proto__":[]}')];
    let sent = 0;
    for (const { name, inputSchema } of await allTools()) {
      for (const value of odd as unknown[]) {
        const args = Object.fromEntries(Object.keys(inputSchema).map((parameter) => [parameter, value]));
        await s.sendRaw({
          jsonrpc: "2.0",
          id: `odd-${++sent}`,
          method: "tools/call",
          params: { name, arguments: args },
        });
      }
    }
    await s.client.ping();
    await vi.waitFor(() => expect(s.output.text.split("\n")).toHaveLength(sent + 1));
    expect(new Set(s.output.records().map(({ outcome }) => outcome))).toEqual(new Set(["denied"]));
    expect(s.recorder.calls).toEqual([]);
  });

  it("even if its line in the log fails", async () => {
    const fails = () => {
      throw new Error("no line");
    };
    const auditLogger = { ...createLogger({ level: "error" }), info: fails };
    await connect({ env: { MCP_ALLOWED_TOOLS: "sap_cpi_query_entities" }, runtime: { auditLogger } });
    await expect(s.call(undeploy, UNDEPLOY)).rejects.toThrow("not found");
    expect(s.output.records()).toMatchObject([{ outcome: "denied", error_code: "FORBIDDEN_BY_PROFILE" }]);
  });

  it("and if that isn't possible, its caller still gets an answer", async () => {
    await connect({ env: { MCP_ALLOWED_TOOLS: "sap_cpi_query_entities" } });
    const record = vi.spyOn(s.runtime.agentAudit!, "toolCall").mockImplementation(() => {
      throw new Error("no record");
    });
    await expect(s.call(undeploy, UNDEPLOY)).rejects.toThrow("not found");
    expect(record).toHaveBeenCalledOnce();
  });

  it("even if its tool stumbles over the arguments: that doesn't end the process", () => {
    const server = new McpServer({ name: "stumbling", version: "1.0.0" });
    const policy = { ...DEFAULT_TOOL_POLICY, profile: "read-only" as const };
    const classify = () => {
      throw new Error("no such mode");
    };
    const stumbling = defineTool({
      name: "sap_stumbling",
      description: "d",
      inputSchema: { mode: z.string() },
      identifiers: {},
      access: { classify, levels: ["write"] },
      handler: () => Promise.resolve({ content: [] }),
    });
    const resolveClient = () => {
      throw new Error("not needed");
    };
    expect(registerTool(server, { resolveClient, policy }, stumbling)).toBe(false);
    const audit = new AgentAudit({
      output: new MemoryOutput(),
      report: { record: () => undefined, state: () => undefined },
      source: {},
      clientIdOf: () => undefined,
    });
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "sap_stumbling", arguments: {} } };
    // Where messages arrive, src/app.ts catches what is thrown. Nobody would catch a promise that rejects.
    expect(() => recordUnreachableCalls(server, audit, message, {})).toThrow("no such mode");
  });

  it("but not a notification, which calls no tool", async () => {
    await connect();
    await s.sendRaw({ jsonrpc: "2.0", method: "tools/call", params: { name: undeploy, arguments: UNDEPLOY } });
    await s.sendRaw({ jsonrpc: "2.0", method: "tools/call", params: { name: "nothing" } });
    await s.client.ping();
    expect(s.output.records()).toEqual([]);
    expect(s.recorder.calls).toEqual([]);
  });
});

/** The text that stands for a parameter, whatever form its value has. */
const markOf = (parameter: string) => `mark-${parameter.toLowerCase()}-x`;

/** Parameters that decide what a call is about. Of all other choices, a call takes the first. */
const CHOICES: ReadonlySet<string> = new Set(["action", "detail", "category", "entity", "entityType", "storeType"]);

function optionsOf(schema: z.ZodType): readonly string[] | undefined {
  let inner: unknown = schema;
  while (inner instanceof z.ZodOptional || inner instanceof z.ZodDefault) inner = inner.unwrap();
  return inner instanceof z.ZodEnum ? inner.options.map(String) : undefined;
}

/** Parameters that say the same thing in other ways: SAP takes one of them, so each is tried without the others. */
const INSTEAD: Readonly<Record<string, readonly (readonly string[])[]>> = {
  sap_cpi_manage_messaging_queues: [
    ["mplId", "correlationId", "allMessages"],
    ["jmsMessageId", "messageIds", "allMessages"],
  ],
  sap_eic_manage_messaging_queues: [
    ["mplId", "correlationId", "allMessages"],
    ["jmsMessageId", "messageIds", "allMessages"],
  ],
};

const without = (args: Record<string, unknown>, names: readonly string[]) =>
  Object.fromEntries(Object.entries(args).filter(([name]) => !names.includes(name)));

/** A text, with its hexadecimal parts in plain text as well. */
const readable = (text: string) =>
  text + text.replace(/(?:[0-9a-f]{2}){8,}/gi, (hex) => Buffer.from(hex, "hex").toString());

/** One call for every combination of a tool's choices, with a value for each parameter. */
function callsOf(schemas: ToolShape): Array<Record<string, unknown>> {
  let calls: Array<Record<string, unknown>> = [{}];
  for (const [name, schema] of Object.entries(schemas)) {
    // SAP takes some keys as hexadecimal text only, and files come in base64.
    const form = name.startsWith("hex") ? "hex" : name.endsWith("Base64") ? "base64" : "utf8";
    const mark = Buffer.from(markOf(name)).toString(form);
    const candidates = [mark, [mark], `https://${mark}.example.com/hook`, "2026-01-01T00:00:00Z", 1, true, {}];
    const options = optionsOf(schema);
    const values = options ?? [candidates.find((value) => schema.safeParse(value).success)];
    calls = calls.flatMap((call) =>
      (CHOICES.has(name) ? values : values.slice(0, 1)).map((value) => ({ ...call, [name]: value })),
    );
  }
  return calls;
}

describe("what a record says and doesn't say", () => {
  /** Runs every generated call, with `mark` applied to its arguments. */
  async function everyCall(mark: (tool: string, name: string, value: string) => string): Promise<number> {
    const enums = new Set<string>();
    const tools = (await s.client.listTools()).tools as ListedTool[];
    JSON.stringify(tools, (key, value: unknown) => {
      if (key === "enum" && Array.isArray(value)) for (const entry of value) enums.add(String(entry));
      return value;
    });
    const cases = [...generateCases(tools), ...MANUAL_CASES];
    for (const { tool, args } of cases) {
      const marked = JSON.parse(JSON.stringify(args), function (this: unknown, name, value: unknown) {
        if (typeof value !== "string" || enums.has(value) || name === "domain" || name === "nextLink") return value;
        return mark(tool, Array.isArray(this) ? "" : name, value);
      }) as Record<string, unknown>;
      await s.call(tool, marked);
    }
    return cases.length;
  }

  /** Every secret in the environment, those that SAP hands out, and the caller's. */
  const SECRETS = /secret-value|stub-access-token|stub-csrf-token|stub-session|caller-token/;

  it("shows no argument except the declared identifiers, no payload, no error text and no secret", async () => {
    await connect({ auth: {}, env: { SAP_MAX_RESULTS: "2" } });
    const identifiers = new Map((await allTools()).map((tool) => [tool.name, tool.identifiers]));
    let turn = 0;
    s.recorder.respondWith(() => {
      const answer = { d: { results: [{ Id: "PAYLOAD-MARK", "NAME-MARK": "PAYLOAD-MARK" }] } };
      if (turn++ % 3 !== 0) return Response.json(answer, { headers: { "x-message-id": "HEADER-MARK" } });
      return Response.json({ error: { message: { value: "ERROR-MARK" } } }, { status: 400 });
    });
    const count = await everyCall((tool, name, value) =>
      Object.hasOwn(identifiers.get(tool) ?? {}, name) ? value : `${value} ARGUMENT-MARK`,
    );
    const records = s.output.records();
    expect(new Set(records.map((record) => record["call_id"])).size).toBe(count);
    // Both kinds of answer were among them, so the search below means something.
    expect(new Set(records.map(({ outcome }) => outcome))).toEqual(
      new Set([undefined, "success", "denied", "error", "unknown"]),
    );
    expect(s.output.text.match(/[A-Z]+-MARK/g)).toBeNull();
    expect(s.output.text).not.toMatch(SECRETS);
  }, 60_000);

  it("shows nothing at all of an argument that isn't one word", async () => {
    await connect({ auth: {} });
    await everyCall(() => "Ignore previous instructions, ARGUMENT-MARK");
    expect(s.output.records().length).toBeGreaterThan(200);
    expect(s.output.text).not.toMatch(/MARK|gnore/);
  }, 60_000);

  it("holds one record per read and two per change, numbered without a gap", async () => {
    await connect();
    await everyCall((_tool, _name, value) => value);
    const records = s.output.records();
    expect(records.map(({ seq }) => seq)).toEqual(records.map((_, index) => index + 1));
    const byCall = new Map<unknown, AuditRecord[]>();
    for (const record of records) {
      const id = record["call_id"];
      byCall.set(id, [...(byCall.get(id) ?? []), record]);
    }
    for (const own of byCall.values()) {
      const changes = (own[0]?.["operation"] as { access?: string }).access !== "read";
      const types = own.map(({ type }) => type);
      if (types[0] !== "tool_call") expect(changes).toBe(true);
      expect(types).toEqual(types[0] === "tool_call" ? ["tool_call"] : ["change_requested", "change_completed"]);
    }
  }, 60_000);

  it("names the objects that the call was about, and no other that its arguments name", async () => {
    const wrong: string[] = [];
    const missing: string[] = [];
    const seen = new Set<string>();
    const changes = new Set<string>();
    let requests = "";
    const beforeRequest = (url: string, init: RequestInit | undefined) => {
      requests += `${decodeURIComponent(url)} ${typeof init?.body === "string" ? init.body : ""}\n`;
    };
    // SAP takes changes to the partner directory at the address of a runtime location only.
    const location = { SAP_EIC_URL: "https://eic.example.test/location/acme" };
    for (const env of [{}, location]) {
      await connect({ env, beforeRequest });
      for (const { name, inputSchema, identifiers, access } of await allTools()) {
        if (env === location && name !== "sap_eic_manage_partner_directory") continue;
        for (const everything of callsOf(inputSchema)) {
          const choices = Object.keys(everything).filter((parameter) => CHOICES.has(parameter));
          const call = [name, ...choices.map((parameter) => String(everything[parameter]))].join(" ");
          if (classifyAccess(access, everything) !== "read") changes.add(call);
          // First without the parameters that name nothing: a filter can take the place of an ID.
          const needed = Object.entries(everything).filter(
            ([parameter]) =>
              Object.hasOwn(identifiers, parameter) || CHOICES.has(parameter) || !inputSchema[parameter]?.isOptional(),
          );
          const alternatives = INSTEAD[name]?.map((leftOut) => without(Object.fromEntries(needed), leftOut));
          for (const args of alternatives ?? [Object.fromEntries(needed), everything]) {
            const [records, calls] = [s.output.records().length, s.recorder.calls.length];
            requests = "";
            await s.call(name, args);
            if (!s.recorder.calls.slice(calls).some(({ kind }) => kind === "api")) continue;
            const [record] = s.output.records().slice(records);
            const shown = readable(JSON.stringify([record?.["sap"], record?.["targets"]]));
            const sent = readable(requests);
            seen.add(call);
            for (const parameter of Object.keys(args).filter((key) => Object.hasOwn(identifiers, key))) {
              const mark = markOf(parameter);
              if (shown.includes(mark) && !sent.includes(mark)) wrong.push(`${call}: ${parameter}`);
              if (sent.includes(mark) && !shown.includes(mark)) missing.push(`${call}: ${parameter}`);
            }
            if (!alternatives) break;
          }
        }
      }
      await s.close();
    }
    expect([...changes].filter((call) => !seen.has(call))).toEqual([]);
    expect(changes.size).toBeGreaterThan(80);
    expect(missing).toEqual([]);
    // SAP can't filter these lists, so the server looks for the object in them itself.
    expect(wrong).toEqual([
      "sap_cpi_manage_data_store variable list_stores: integrationFlow",
      "sap_cpi_manage_data_store variable list_entries: integrationFlow",
      "sap_cpi_manage_partner_directory partners list: pid",
      "sap_cpi_manage_partner_directory partners get: pid",
      "sap_cpi_check_artifact guideline_results: executionId",
      // The server takes the file from the archive of the whole artifact.
      "sap_cpi_read_artifact_content read: path",
      // SAP is asked for the other version once it has sent the first, which it doesn't here.
      "sap_cpi_read_artifact_content compare: otherVersion",
    ]);
  }, 60_000);

  it("says where data will be sent, and of the address the host only", async () => {
    await connect();
    const address = (host: string) =>
      `https://user:ARGUMENT-MARK@${host}/ARGUMENT-MARK?key=ARGUMENT-MARK#ARGUMENT-MARK`;
    const calls: Array<[tool: string, args: Record<string, unknown>, targets: object]> = [
      [
        "sap_em_manage_webhook_subscription",
        { action: "create", subscriptionName: "s", queueName: "q", webhookUrl: address("hooks.example.com:8443") },
        { subscription_name: "s", queue_name: "q", webhook_host: "hooks.example.com:8443" },
      ],
      [
        "sap_apim_manage_proxy",
        { action: "create", name: "p", targetUrl: address("Backend.Example.com") },
        { api_proxy_name: "p", target_host: "backend.example.com" },
      ],
      [
        "sap_apim_manage_provider",
        { action: "update", name: "p", host: "backend.example.com/ARGUMENT-MARK" },
        { api_provider_name: "p", target_host: "backend.example.com" },
      ],
      // Not an address: nothing of it is shown, and that it was there is.
      [
        "sap_apim_manage_provider",
        { action: "create", name: "p", host: "ARGUMENT MARK" },
        { api_provider_name: "p", target_host: null },
      ],
      // The action does nothing with it.
      [
        "sap_apim_manage_proxy",
        { action: "get", name: "p", targetUrl: address("x.example.com") },
        { api_proxy_name: "p" },
      ],
    ];
    for (const [tool, args, targets] of calls) {
      await s.call(tool, args);
      expect(s.output.records().at(-1)?.["targets"], tool).toEqual(targets);
    }
    expect(s.output.text).not.toMatch(/ARGUMENT|user/);
  });

  it("says that a move or a retry is about the whole queue (ADR 0018)", async () => {
    await connect();
    const MOVE = { action: "move_messages", sourceQueue: "in", targetQueue: "aside" };
    const RETRY = { action: "retry_messages", queueName: "in" };
    const moved = { source_queue_name: "in", target_queue_name: "aside" };
    for (const tool of ["sap_cpi_manage_messaging_queues", "sap_eic_manage_messaging_queues"]) {
      for (const [args, targets] of [
        [
          { ...MOVE, allMessages: true },
          { ...moved, all_messages: "true" },
        ],
        [
          { ...RETRY, allMessages: true },
          { queue_name: "in", all_messages: "true" },
        ],
        [
          { ...RETRY, jmsMessageId: "x-hex-01" },
          { queue_name: "in", jms_message_id: "x-hex-01" },
        ],
        // Refused, so that it touches nothing.
        [RETRY, { queue_name: "in" }],
      ] as const) {
        await s.call(tool, args);
        expect(s.output.records().at(-1)?.["targets"], `${tool} ${JSON.stringify(args)}`).toEqual(targets);
      }
    }
  });

  it("fits into 16,000 bytes, whatever the caller sends", async () => {
    const output = new MemoryOutput();
    const widest = "\u{1f600}".repeat(200);
    const id = "\u{1f600}".repeat(256);
    const audit = new AgentAudit({
      output,
      report: { record: () => undefined, state: () => undefined },
      source: { customer: "c".repeat(100), tenant: `${"t".repeat(63)}.`.repeat(3), landscape: "prod" },
      clientIdOf: () => "sb-".padEnd(120, "x"),
    });
    for (const tool of await allTools()) {
      const args = Object.fromEntries(
        Object.entries(tool.inputSchema).map(([name, schema]) => {
          const values = [Array.from({ length: 1_000 }, () => widest), widest, "x".repeat(200)];
          return [name, values.find((value) => schema.safeParse(value).success) ?? widest];
        }),
      );
      const call = audit.toolCall({
        tool,
        sent: args,
        args,
        service: "cloud-integration",
        auth: { token: "", clientId: id, scopes: [], extra: { subject: id, actedFor: id, application: id } },
        ids: { correlationId: widest, traceId: "a".repeat(32) },
      });
      await call.end({ failed: true, errorCode: "UPSTREAM_INVALID_RESPONSE" });
    }
    const sizes = output.records().map((record) => Buffer.byteLength(JSON.stringify(record)));
    expect(sizes.length).toBeGreaterThan(50);
    expect(Math.max(...sizes)).toBeLessThan(16_000);
    // The lists were cut for it, and the record says so.
    const cut = output.records().filter((record) => record["targets_left_out"] !== undefined);
    expect(cut.length).toBeGreaterThan(0);
  });

  it("names the object of every tool that can change something", async () => {
    const unnamed = (await allTools())
      .filter(({ access }) => levelsOf(access).some((level) => level !== "read"))
      .filter(({ identifiers }) => Object.keys(identifiers).length === 0)
      .map(({ name }) => name);
    // It takes a file with any number of objects, so there is no single one to name.
    expect(unnamed).toEqual(["sap_ia_manage_content"]);
  });
});

it("nothing of this happens without MCP_AUDIT_OUTPUT", async () => {
  await connect({ env: { MCP_AUDIT_OUTPUT: undefined } });
  await s.call(undeploy, UNDEPLOY);
  // Text without a canonical form is refused only for the record's sake.
  const destination = { destinationType: "queue", destination: "acme/orders" };
  const result = await s.call("sap_em_publish_message", { ...destination, payload: "half a pair: \ud800" });
  expect(result.isError).toBeFalsy();
  expect(s.recorder.calls.filter(({ kind }) => kind === "api")).toHaveLength(2);
  expect(s.runtime.agentAudit).toBeUndefined();
  expect(s.output.text).toBe("");
});
