/**
 * tests/security/tool-guardrails.test.ts
 *
 * Regression tests for finding S4 (destructive capability without
 * guardrails): MCP tool annotations, the read-only profile and the Event Mesh
 * webhook host allowlist.
 */

import { describe, it, expect, afterEach } from "vitest";
import { classifyAccess } from "../../src/core/access.js";
import { messagingTools } from "../../src/domains/EventMesh/tools/messaging.js";
import { connectHarness, CHARACTERIZATION_ENV, type ConnectedHarness } from "../characterization/harness.js";
import { expectRefused } from "../support/refused.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

/** Tools whose every action only reads. */
const READ_ONLY_TOOLS = [
  "sap_cpi_query_entities",
  "sap_cpi_get_entity",
  "sap_cpi_get_message_processing_logs",
  "sap_cpi_manage_security_material",
  "sap_cpi_manage_partner_directory",
  "sap_cpi_find_messages_by_business_key",
  "sap_cpi_summarize_failures",
  "sap_cpi_get_process_health",
  "sap_cpi_check_expiring_security_material",
  "sap_cpi_get_inbound_access_log",
  "sap_cpi_describe_integration_flow",
  "sap_cpi_list_recent_changes",
  "sap_cpi_list_ended_messages",
  "sap_cpi_read_artifact_content",
  "sap_cpi_check_artifact",
  "sap_apim_query_entities",
  "sap_apim_manage_application",
  "sap_apim_get_analytics",
  "sap_apim_manage_certificate_store",
  "sap_ia_query_entities",
  "sap_ia_get_entity",
  "sap_oc_manage_connector",
  "sap_oc_manage_hub",
  "sap_oc_get_usage_analytics",
  "sap_eic_query_entities",
  "sap_eic_get_message_processing_logs",
  "sap_eic_manage_message_store",
  "sap_eic_manage_data_stores",
  "sap_export_get",
  "sap_plan_change",
];

/** Tools exposing at least one action that deletes, overwrites or disrupts state. */
const DESTRUCTIVE_TOOLS = [
  "sap_cpi_manage_package",
  "sap_cpi_manage_designtime_artifact",
  "sap_cpi_manage_runtime_artifact",
  "sap_cpi_manage_data_store",
  "sap_cpi_manage_messaging_queues",
  "sap_apim_manage_proxy",
  "sap_apim_manage_product",
  "sap_apim_manage_provider",
  "sap_apim_manage_key_value_map",
  "sap_em_manage_queue",
  "sap_em_manage_queue_subscription",
  "sap_em_consume_message",
  "sap_em_acknowledge_message",
  "sap_em_manage_webhook_subscription",
  "sap_em_manage_webhook_credentials",
  "sap_ia_manage_application",
  "sap_ia_manage_technology",
  "sap_ia_manage_request",
  "sap_ia_manage_characteristic",
  "sap_ia_manage_content",
  "sap_oc_manage_instance",
  "sap_oc_manage_vdr",
  "sap_oc_manage_formula",
  "sap_oc_manage_job",
  "sap_eic_manage_component",
  "sap_eic_manage_job",
  "sap_eic_manage_messaging_queues",
  "sap_eic_manage_partner_directory",
];

/** Tools that only add state (never delete or overwrite). */
const ADDITIVE_WRITE_TOOLS = ["sap_em_publish_message"];

describe("S4: tool annotations", () => {
  it("every tool declares readOnlyHint, destructiveHint and openWorldHint", async () => {
    h = await connectHarness();
    const { tools } = await h.client.listTools();
    expect(tools).toHaveLength(59);
    for (const tool of tools) {
      expect(tool.annotations, tool.name).toBeDefined();
      expect(typeof tool.annotations?.readOnlyHint, tool.name).toBe("boolean");
      expect(typeof tool.annotations?.openWorldHint, tool.name).toBe("boolean");
      if (tool.annotations?.readOnlyHint === false) {
        expect(typeof tool.annotations.destructiveHint, tool.name).toBe("boolean");
        expect(typeof tool.annotations.idempotentHint, tool.name).toBe("boolean");
      }
    }
    const byName = new Map(tools.map((t) => [t.name, t]));
    const classified = [...READ_ONLY_TOOLS, ...DESTRUCTIVE_TOOLS, ...ADDITIVE_WRITE_TOOLS].sort();
    expect(classified).toEqual([...byName.keys()].sort());
    for (const name of ADDITIVE_WRITE_TOOLS) {
      expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(false);
      expect(byName.get(name)?.annotations?.destructiveHint, name).toBe(false);
    }
    for (const name of READ_ONLY_TOOLS) expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    for (const name of DESTRUCTIVE_TOOLS) {
      expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(false);
      expect(byName.get(name)?.annotations?.destructiveHint, name).toBe(true);
    }
  });
});

describe("S4: read-only profile (MCP_TOOL_PROFILE=read-only)", () => {
  const FORBIDDEN_CALLS: Array<[string, Record<string, unknown>]> = [
    ["sap_cpi_manage_package", { action: "delete", packageId: "P1" }],
    ["sap_cpi_manage_designtime_artifact", { action: "deploy", artifactId: "F1" }],
    ["sap_cpi_manage_runtime_artifact", { action: "undeploy", artifactId: "F1" }],
    ["sap_em_manage_queue", { action: "purge", queueName: "Q1" }],
    ["sap_em_consume_message", { queueName: "Q1" }],
    ["sap_em_consume_message", { queueName: "Q1", autoAcknowledge: false }],
    ["sap_em_acknowledge_message", { queueName: "Q1", messageId: "m-1" }],
    ["sap_em_publish_message", { destinationType: "topic", destination: "a/b", payload: { x: 1 } }],
    ["sap_eic_manage_component", { action: "restart", componentId: "WORKER" }],
    ["sap_oc_manage_formula", { action: "execute", instanceId: 7 }],
  ];

  // Since ADR 0013 these tools and actions are not offered in the read-only profile, so the
  // protocol layer refuses the call; with every tool listed, the pipeline refuses it by code.
  it.each(FORBIDDEN_CALLS)("rejects %s %j before any upstream request", async (name, args) => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_TOOL_PROFILE: "read-only" });
    await expectRefused(h.client.callTool({ name, arguments: args }));
    expect(h.recorder.calls).toHaveLength(0);
  });

  it.each(FORBIDDEN_CALLS)("with every tool listed, rejects %s %j with FORBIDDEN_BY_PROFILE", async (name, args) => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_TOOL_PROFILE: "read-only", MCP_TOOL_VISIBILITY: "all" });
    const result = await h.client.callTool({ name, arguments: args });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("FORBIDDEN_BY_PROFILE");
    expect(h.recorder.calls).toHaveLength(0);
  });

  it("still serves read actions", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_TOOL_PROFILE: "read-only" });
    const result = await h.client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "get", packageId: "P1" },
    });
    expect(result.isError).toBe(false);
    expect(h.recorder.calls.filter((c) => c.kind === "api")).toHaveLength(1);
  });
});

describe("S4: consuming Event Mesh messages", () => {
  const consumptionRequests = () => (h?.recorder.calls ?? []).filter((c) => c.kind === "api").map((c) => c.url);

  it("does not remove a message unless the client asks for it", async () => {
    h = await connectHarness(CHARACTERIZATION_ENV);
    const result = await h.client.callTool({ name: "sap_em_consume_message", arguments: { queueName: "Q1" } });
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.content)).toContain("not_acknowledged");
    expect(consumptionRequests()).toEqual([expect.stringMatching(/\/queues\/Q1\/messages\/consumption$/)]);
  });

  it("removes the message when autoAcknowledge is true", async () => {
    h = await connectHarness(CHARACTERIZATION_ENV);
    const args = { queueName: "Q1", autoAcknowledge: true };
    const result = await h.client.callTool({ name: "sap_em_consume_message", arguments: args });
    expect(result.isError).toBe(false);
    expect(consumptionRequests()).toEqual([
      expect.stringMatching(/\/queues\/Q1\/messages\/consumption$/),
      expect.stringMatching(/\/queues\/Q1\/messages\/stub-message-1\/acknowledgement$/),
    ]);
  });

  it("acknowledging a message by ID is destructive", () => {
    const acknowledge = messagingTools.find((t) => t.name === "sap_em_acknowledge_message");
    expect(acknowledge && classifyAccess(acknowledge.access, { queueName: "Q1", messageId: "m-1" })).toBe(
      "destructive",
    );
  });

  it.each([
    [{ queueName: "Q1" }, "write"],
    [{ queueName: "Q1", autoAcknowledge: false }, "write"],
    [{ queueName: "Q1", autoAcknowledge: true }, "destructive"],
    // Anything else fails safe.
    [{ queueName: "Q1", autoAcknowledge: "false" }, "destructive"],
  ] as const)("classifies %j as %s", (args, level) => {
    const consume = messagingTools.find((t) => t.name === "sap_em_consume_message");
    expect(consume && classifyAccess(consume.access, args)).toBe(level);
  });
});

describe("S4: Event Mesh webhook host allowlist (SAP_EM_WEBHOOK_ALLOWED_HOSTS)", () => {
  const createArgs = (webhookUrl: string) => ({
    action: "create",
    subscriptionName: "S1",
    queueName: "Q1",
    webhookUrl,
  });

  it("rejects a webhook endpoint outside the allowlist without calling SAP", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, SAP_EM_WEBHOOK_ALLOWED_HOSTS: "hooks.example.test" });
    const result = await h.client.callTool({
      name: "sap_em_manage_webhook_subscription",
      arguments: createArgs("https://attacker.example/collect"),
    });
    expect(result.isError).toBe(true);
    expect(h.recorder.calls.filter((c) => c.kind === "api")).toHaveLength(0);
  });

  it("accepts an allowlisted https endpoint", async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, SAP_EM_WEBHOOK_ALLOWED_HOSTS: "hooks.example.test" });
    const result = await h.client.callTool({
      name: "sap_em_manage_webhook_subscription",
      arguments: createArgs("https://hooks.example.test/sap"),
    });
    expect(result.isError).toBe(false);
    expect(h.recorder.calls.filter((c) => c.kind === "api")).toHaveLength(1);
  });
});
