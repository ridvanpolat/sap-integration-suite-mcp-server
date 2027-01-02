/**
 * tests/security/mask-written-back.test.ts
 *
 * ADR 0008: a result shows `[REDACTED]` in place of a secret, and `[PAYLOAD_ACCESS_DISABLED]` in place of data that needs
 * payload access. If a caller sent one back in a change, SAP would take it for the value. So no change and no plan with it
 * gets as far as SAP.
 */

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { classifyAccess } from "../../src/core/access.js";
import type { ApprovalGate } from "../../src/core/approval/gate.js";
import { DEFAULT_TOOL_POLICY, defineTool, runToolCall } from "../../src/core/tools.js";
import { CHARACTERIZATION_ENV, connectHarness, textOf, type ConnectedHarness } from "../characterization/harness.js";
import { generateCases, type ListedTool } from "../characterization/cases.js";
import { allTools } from "../support/tools.js";

const MASK = "[REDACTED]";
const NOT_SHOWN = "[PAYLOAD_ACCESS_DISABLED]";
const EDGE = { ...CHARACTERIZATION_ENV, SAP_EIC_URL: "https://eic.example.test/location/edge01" };

let h: ConnectedHarness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await h!.client.callTool({ name, arguments: args });
  return { text: textOf(result), isError: result.isError === true };
}
const sent = () => h!.recorder.calls.splice(0).map(({ method, url }) => `${method} ${new URL(url).pathname}`);

describe("a masked value never goes back to SAP", () => {
  it("not when a caller saves what it has just read", async () => {
    h = await connectHarness(EDGE);
    h.recorder.respondWith(() => Response.json({ d: { Pid: "acme", Id: "db_password", Value: "tiger" } }));
    const parameter = { pid: "acme", id: "db_password" };
    const read = await call("sap_eic_manage_partner_directory", { action: "get_string_parameter", ...parameter });
    const { Value: value } = JSON.parse(read.text) as { Value: string };
    expect(value).toBe(MASK);
    sent();
    for (const action of ["create_string_parameter", "update_string_parameter"]) {
      const { text, isError } = await call("sap_eic_manage_partner_directory", { action, ...parameter, value });
      expect(isError).toBe(true);
      expect(text).toMatch(/^\[INVALID_REQUEST\] value: "\[REDACTED\]" stands for a secret .* nothing was sent\./);
    }
    expect(sent()).toEqual([]);
  });

  it.each<[tool: string, args: Record<string, unknown>, argument: string]>([
    [
      "sap_eic_manage_job",
      {
        action: "update",
        jobId: "42",
        parameters: [
          { Name: "Days", Value: 7 },
          { Name: "db_password", Value: MASK },
        ],
        schedule: { Hour: "1" },
      },
      "parameters",
    ],
    [
      "sap_apim_manage_key_value_map",
      { action: "create_entry", mapName: "Payments", keyName: "backend", value: MASK },
      "value",
    ],
    [
      "sap_oc_manage_instance",
      { action: "update", instanceId: 7, configuration: { "oauth.api.secret": MASK } },
      "configuration",
    ],
    [
      "sap_em_publish_message",
      { destinationType: "queue", destination: "orders", payload: JSON.stringify({ user: "anna", password: MASK }) },
      "payload",
    ],
  ])("in %s, and not in a plan for it either", async (tool, args, argument) => {
    // A plan masks secrets with this setting as well, so its arguments can come back too.
    for (const redact of ["true", "false"]) {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_REDACT_SECRETS: redact });
      for (const [name, given] of [
        [tool, args],
        ["sap_plan_change", { tool, arguments: args }],
      ] as const) {
        const { text, isError } = await call(name, given);
        expect(isError, name).toBe(true);
        expect(text).toContain(`[INVALID_REQUEST] ${argument}: "${MASK}" stands for a secret`);
      }
      expect(sent()).toEqual([]);
      await h.close();
    }
  });

  it.each(["true", "false"])("nor does data that isn't shown, with MCP_ALLOW_PAYLOAD_ACCESS=%s", async (access) => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_ALLOW_PAYLOAD_ACCESS: access });
    const started = { action: "execute", instanceId: 9 };
    const message = { destinationType: "queue", destination: "orders" };
    for (const [tool, args, argument] of [
      ["sap_oc_manage_formula", { ...started, trigger: { args: NOT_SHOWN } }, "trigger"],
      ["sap_oc_manage_formula", { ...started, trigger: { order: { items: [{ id: NOT_SHOWN }] } } }, "trigger"],
      ["sap_em_publish_message", { ...message, payload: JSON.stringify({ name: NOT_SHOWN }) }, "payload"],
    ] as const) {
      for (const [name, given] of [
        [tool, args],
        ["sap_plan_change", { tool, arguments: args }],
      ] as const) {
        const { text, isError } = await call(name, given);
        expect(isError, name).toBe(true);
        expect(text).toMatch(
          /^\[INVALID_REQUEST\] \w+: "\[PAYLOAD_ACCESS_DISABLED\]" stands for data .* nothing was sent\./,
        );
        expect(text).toContain(`${argument}: "${NOT_SHOWN}"`);
      }
    }
    expect(sent()).toEqual([]);
  });

  it("in no change of any tool", async () => {
    const definitions = new Map((await allTools()).map((tool) => [tool.name, tool]));
    h = await connectHarness(CHARACTERIZATION_ENV);
    const { tools } = await h.client.listTools();
    const changed = new Set<string>();
    for (const { id, tool, args } of generateCases(tools as unknown as ListedTool[])) {
      const definition = definitions.get(tool);
      if (!definition || classifyAccess(definition.access, args) === "read") continue;
      // The generated text of an argument is its name with a number.
      for (const name of Object.keys(args).filter((key) => args[key] === `${key}-1`)) {
        for (const [mark, meaning] of [
          [MASK, "a secret"],
          [NOT_SHOWN, "data"],
        ]) {
          const { text } = await call(tool, { ...args, [name]: mark });
          expect(text, id).toContain(`[INVALID_REQUEST] ${name}: "${mark}" stands for ${meaning}`);
        }
        changed.add(tool);
      }
    }
    expect(sent()).toEqual([]);
    expect(changed.size).toBeGreaterThan(25);
  });

  it("and nobody is asked to approve it", async () => {
    let asked = 0;
    const approval = { decide: () => Promise.reject(new Error(`asked ${++asked} times`)) } as unknown as ApprovalGate;
    const tool = defineTool({
      name: "t",
      description: "d",
      inputSchema: { value: z.string() },
      identifiers: {},
      access: { level: "write" },
      handler: () => Promise.resolve({ content: [{ type: "text", text: "saved" }] }),
    });
    const deps = { resolveClient: () => ({}) as never, policy: { ...DEFAULT_TOOL_POLICY, approval } };
    const answer = async (value: string) => JSON.stringify(await runToolCall(tool, { value }, {}, deps));
    expect(await answer(MASK)).toContain("nothing was sent");
    expect(asked).toBe(0);
    expect(await answer("tiger")).toContain("asked 1 times");
  });

  it("while a text about such a mark is sent, and so is a call that reads", async () => {
    h = await connectHarness(CHARACTERIZATION_ENV);
    const message = {
      destinationType: "queue",
      destination: "orders",
      payload: { text: `The log said ${MASK} twice` },
    };
    expect((await call("sap_em_publish_message", message)).isError).toBe(false);
    expect((await call("sap_cpi_query_entities", { entity: "Partners", filter: MASK })).isError).toBe(false);
    expect(sent().filter((request) => !request.includes("token"))).toHaveLength(2);
  });
});
