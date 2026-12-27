/**
 * tests/core/agent-audit.test.ts
 *
 * The records of a process (ADR 0017): its start with the settings that matter for security, its
 * heartbeat and its stop. And which identifiers a record shows of a call.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { parseEnvConfig } from "../../src/config/env.js";
import { AgentAudit } from "../../src/core/agent-audit/agent-audit.js";
import { identifiersOf, oneWord, sapObject, withNames } from "../../src/core/agent-audit/identifiers.js";
import { auditSettings } from "../../src/core/agent-audit/settings.js";
import { createLogger } from "../../src/core/logger.js";
import { createRuntime, startAudit } from "../../src/runtime.js";
import { readiness } from "../../src/transports/metrics-server.js";
import { AUDIT_ENV, MemoryOutput } from "../support/audit-records.js";
import { allTools } from "../support/tools.js";

afterEach(() => void vi.useRealTimers());

const ids = { correlationId: "s.1" };
const nobody = { auth: undefined, ids };

function auditOn(output: MemoryOutput) {
  const states: string[] = [];
  const report = { record: () => undefined, state: (state: string) => void states.push(state) };
  const source = { customer: "acme", tenant: "acme-test" };
  return { audit: new AgentAudit({ output, report, source, clientIdOf: () => undefined }), states };
}

describe("a process", () => {
  const settings = (env: Record<string, string | undefined> = {}) =>
    auditSettings(parseEnvConfig({ ...AUDIT_ENV, ...env }), () => undefined, { transport: "stdio" });

  it("records its start and its stop with the settings that matter for security, and no secret", async () => {
    const output = new MemoryOutput();
    const config = parseEnvConfig({
      ...AUDIT_ENV,
      SAP_CPI_URL: "https://acme-test.it-cpi001.example.test/api/v1",
      MCP_ALLOWED_TOOLS: "sap_cpi_get_entity,sap_cpi_manage_package:get,sap_cpi_manage_package:list_artifacts",
      MCP_TOOL_PROFILE: "read-only",
      SAP_OC_URL: undefined,
    });
    const runtime = createRuntime(config, { auditOutput: output });
    await startAudit(runtime, { transport: "streamable-http", issuer: "https://login.example.test/acme" });
    await runtime.agentAudit?.stop();

    const [started, stopped, ...others] = output.records();
    expect(others).toEqual([]);
    expect(started).toMatchObject({ type: "server_started", seq: 1 });
    expect(started?.["settings"]).toEqual({
      transport: "streamable-http",
      authentication: "bearer",
      issuer: "https://login.example.test/acme",
      tool_profile: "read-only",
      allowed_tools: ["sap_cpi_get_entity", "sap_cpi_manage_package:get", "sap_cpi_manage_package:list_artifacts"],
      tool_visibility: "permitted",
      payload_access: true,
      content_reads: true,
      content_writes: false,
      redact_secrets: true,
      export_tool: true,
      approval: "off",
      services: [
        { service: "cloud-integration", host: "acme-test.it-cpi001.example.test", client_id: "cpi-client" },
        { service: "api-management", host: "apim.example.test", client_id: "apim-client" },
        { service: "event-mesh", host: "em.example.test", client_id: "em-client" },
        { service: "integration-assessment", host: "ia.example.test", client_id: "ia-client" },
        { service: "edge-integration-cell", host: "eic.example.test", client_id: "eic-client" },
      ],
    });
    expect(stopped).toMatchObject({ type: "server_stopped", seq: 2, settings: started?.["settings"] });
    expect(output.text).not.toMatch(/secret-value/);
  });

  it("says which packages can be changed, where any can", () => {
    const writes = {
      MCP_ALLOW_CONTENT_WRITES: "true",
      MCP_WRITE_PACKAGES: "acme,globex",
      MCP_LANDSCAPE: "dev",
      MCP_ALLOWED_TOOLS: "sap_cpi_change_artifact_content",
    };
    expect(settings(writes)).toMatchObject({ content_writes: true, write_packages: ["acme", "globex"] });
    expect(settings({ MCP_WRITE_PACKAGES: "acme" })).toMatchObject({
      content_writes: false,
      write_packages: undefined,
    });
  });

  it("names no issuer, no list of tools and no client ID that it doesn't have", () => {
    const own = settings({
      SAP_CPI_TOKEN_URL: undefined,
      SAP_CPI_CLIENT_ID: undefined,
      SAP_CPI_CLIENT_SECRET: undefined,
    });
    expect(own).toMatchObject({ authentication: "none", issuer: undefined, allowed_tools: undefined });
    expect(own.services.map(({ service, client_id }) => [service, client_id])).toEqual(
      expect.arrayContaining([
        ["cloud-integration", undefined],
        // Its two secrets come without an ID.
        ["open-connectors", undefined],
      ]),
    );
  });

  it("fits every tool and action of a list into its first record", async () => {
    const output = new MemoryOutput();
    const names = (await allTools()).flatMap(({ name, access }) =>
      "actions" in access ? Object.keys(access.actions).map((action) => `${name}:${action}`) : [name],
    );
    expect(names.length).toBeGreaterThan(150);
    const { audit } = auditOn(output);
    await audit.start(settings({ MCP_ALLOWED_TOOLS: names.join(",") }));
    await audit.stop();
    expect(output.records()[0]?.["settings"]).toMatchObject({ allowed_tools: names });
    for (const line of output.text.trim().split("\n")) expect(Buffer.byteLength(line)).toBeLessThan(16_000);
  });

  it("doesn't start when its first record can't be written", async () => {
    const closed = new MemoryOutput();
    closed.failure = new Error("EACCES");
    const start = (output: MemoryOutput) => {
      const logger = createLogger({ level: "error", sink: () => undefined });
      return startAudit(createRuntime(parseEnvConfig(AUDIT_ENV), { auditOutput: output, logger }), {
        transport: "stdio",
      });
    };
    await expect(start(closed)).rejects.toThrow("The audit records can't be written to MCP_AUDIT_OUTPUT: EACCES");

    // It opens, and the disk is full.
    const full = new MemoryOutput();
    full.open = () => Promise.resolve();
    full.failure = new Error("ENOSPC");
    await expect(start(full)).rejects.toThrow("the first record could not be written");
  });

  it("gives a sign of life every five minutes, until it stops", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const output = new MemoryOutput();
    const { audit } = auditOn(output);
    await audit.start(settings());
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(output.records()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
    await audit.stop();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    const records = output.records();
    expect(records.map(({ type, seq }) => [type, seq])).toEqual([
      ["server_started", 1],
      ["heartbeat", 2],
      ["heartbeat", 3],
      ["server_stopped", 4],
    ]);
    expect(new Set(records.map((record) => record["instance_id"])).size).toBe(1);
  });

  it("writes its last record after those of the calls that end meanwhile, and waits for no other", async () => {
    const output = new MemoryOutput();
    const { audit } = auditOn(output);
    await audit.start(settings());
    const [tool] = await allTools();
    const call = () => audit.toolCall({ tool, sent: { entity: "Variables" }, ...nobody });
    const ending = call();
    call();
    const stopped = audit.stop();
    setTimeout(() => void ending.end({ failed: false }), 50);
    await stopped;
    expect(output.records().map(({ type }) => type)).toEqual(["server_started", "tool_call", "server_stopped"]);
  });

  it("isn't ready while records are lost, and is again with the next one that is written", async () => {
    const output = new MemoryOutput();
    const logger = createLogger({ level: "error", sink: () => undefined });
    const runtime = createRuntime(parseEnvConfig({ ...AUDIT_ENV, MCP_METRICS_PORT: "0" }), {
      auditOutput: output,
      logger,
    });
    const audit = runtime.agentAudit;
    const read = async () => audit?.resourceRead({ resource: undefined, ...nobody }).end({ failed: false });
    await startAudit(runtime, { transport: "stdio" });
    // Both are there before the first loss: an alert on an increase can't see a series that starts above zero.
    expect(runtime.metrics.render()).toContain('\nmcp_audit_records_total{result="lost"} 0\n');
    expect(readiness(runtime)).toMatchObject({ status: "ready", audit: "ok" });
    output.failure = new Error("ENOSPC");
    await read();
    await read();
    expect(readiness(runtime)).toMatchObject({ status: "degraded", audit: "failing" });
    output.failure = undefined;
    await read();
    expect(readiness(runtime)).toMatchObject({ status: "ready", audit: "ok" });
    await audit?.stop();
    const counted = runtime.metrics
      .render()
      .split("\n")
      .filter((line) => line.startsWith("mcp_audit_records_total"));
    expect(counted.sort()).toEqual([
      'mcp_audit_records_total{result="lost"} 2',
      'mcp_audit_records_total{result="written"} 3',
    ]);
  });

  it("says nothing about audit records when it keeps none", () => {
    const runtime = createRuntime(parseEnvConfig({ ...AUDIT_ENV, MCP_AUDIT_OUTPUT: "", MCP_METRICS_PORT: "0" }));
    expect(readiness(runtime)).not.toHaveProperty("audit");
    expect(runtime.metrics.render()).not.toMatch(/^mcp_audit_records_total\{/m);
  });
});

describe("the identifiers of a call", () => {
  const find = async (name: string) => {
    const tool = (await allTools()).find((candidate) => candidate.name === name);
    if (!tool) throw new Error(name);
    return tool;
  };

  it("are SAP's main objects in `sap`, and all others in `targets`", async () => {
    const store = await find("sap_cpi_manage_data_store");
    const args = {
      action: "delete_entry",
      storeType: "data_store",
      dataStoreName: "acme_store",
      integrationFlow: "acme_orders",
      entryId: "42",
    };
    const { sap, targets, leftOut } = identifiersOf(store, args);
    expect(sap).toEqual({ ci: { iflow: { id: "acme_orders" } } });
    expect(targets).toMatchObject({ data_store_name: "acme_store", entry_id: "42" });
    expect(leftOut).toBe(0);
  });

  it.each([
    ["IntegrationPackages", "acme", { ci: { package: { id: "acme" } } }, {}],
    [
      "IntegrationDesigntimeArtifacts",
      "Id='acme_orders',Version='active'",
      { ci: { iflow: { id: "acme_orders" } } },
      {},
    ],
    ["IntegrationDesigntimeArtifacts", "(Version='active',Id='acme''s')", { ci: { iflow: { id: "acme's" } } }, {}],
    ["IntegrationRuntimeArtifacts", "acme_orders", { ci: { iflow: { id: "acme_orders" } } }, {}],
    ["MessageProcessingLogs", "MessageGuid='AGabc'", { ci: { mpl: { id: "AGabc" } } }, {}],
    // A key that SAP wouldn't take either names nothing.
    ["IntegrationPackages", "Id='acme' or Id='globex'", { ci: { package: { id: null } } }, {}],
    ["IntegrationPackages", "Name='acme'", { ci: { package: { id: null } } }, {}],
    ["Variables", "VariableName='v',IntegrationFlow='f'", {}, { id: "VariableName='v',IntegrationFlow='f'" }],
  ])("of sap_cpi_get_entity depend on the entity: %s %s", async (entity, id, sap, targets) => {
    expect(identifiersOf(await find("sap_cpi_get_entity"), { entity, id })).toEqual({
      sap,
      targets: { entity, ...targets },
      leftOut: 0,
    });
  });

  it("share the object they belong to, such as the ID and the name of integration flows", () => {
    const text = z.string();
    const tool = {
      inputSchema: { flow: text, flowName: text, guid: text, correlation: text, inPackage: text },
      identifiers: {
        flow: sapObject.flow,
        flowName: sapObject.flowName,
        guid: sapObject.message,
        correlation: sapObject.correlation,
        inPackage: sapObject.package,
      },
    } as const;
    const args = { flow: "acme_orders", flowName: "Orders", guid: "AGabc", correlation: "c-1", inPackage: "acme" };
    expect(identifiersOf(tool, args).sap).toEqual({
      ci: {
        iflow: { id: "acme_orders", name: "Orders" },
        mpl: { id: "AGabc" },
        correlation: { id: "c-1" },
        package: { id: "acme" },
      },
    });
  });

  it("are one word each, or null", () => {
    expect(
      ["acme_orders", "Bestellung-Übertragung", "a/b:c'd", "x".repeat(200), "\u{1f600}".repeat(200)].map(oneWord),
    ).not.toContain(null);
    const others = [
      "",
      " ",
      "two words",
      "a\nb",
      "a\u00a0b",
      "a\u200bb",
      "a\u202eb",
      "\ud800",
      "a\u0000",
      "x".repeat(201),
    ];
    expect(others.map(oneWord)).toEqual(others.map(() => null));
  });

  it("hold no value of another type, and none that the tool would refuse", () => {
    const tool = {
      inputSchema: { name: z.string().max(5), kind: z.enum(["a", "b"]), ids: z.array(z.string()), n: z.number() },
      identifiers: { name: "targets.name", kind: "targets.kind", ids: "targets.ids", n: "targets.n" },
    } as const;
    const targets = (args: Record<string, unknown>) => identifiersOf(tool, args).targets;
    expect(targets({ name: "acme", kind: "a", ids: ["1", "2 3"], n: 7 })).toEqual({
      name: "acme",
      kind: "a",
      ids: ["1", null],
      n: "7",
    });
    expect(targets({ name: { a: 1 }, kind: "secret", ids: "1", n: "7" })).toEqual({
      name: null,
      kind: null,
      ids: null,
      n: null,
    });
    expect(targets({ name: "too-long" })).toEqual({ name: null });
    // What isn't there isn't named.
    expect(targets({ name: "", kind: null, ids: undefined, other: "x" })).toEqual({});
  });
});

describe("names that a tool learns from SAP", () => {
  it("join those among the arguments, and leave the first record as it was", () => {
    const first = { sap: { ci: { iflow: { id: "acme_orders" } } }, targets: { path: "a.js" } };
    const last = withNames(first, { [sapObject.package]: "acme", "targets.new_content_hash": "5d41" });
    expect(last).toEqual({
      sap: { ci: { iflow: { id: "acme_orders" }, package: { id: "acme" } } },
      targets: { path: "a.js", new_content_hash: "5d41" },
    });
    expect(first).toEqual({ sap: { ci: { iflow: { id: "acme_orders" } } }, targets: { path: "a.js" } });
  });

  it("are shown like those, and left out when there is none", () => {
    const names = { [sapObject.package]: "acme orders", "targets.new_content_hash": undefined };
    expect(withNames({ sap: undefined, targets: undefined }, names)).toEqual({
      sap: { ci: { package: { id: null } } },
      targets: undefined,
    });
  });
});
