/**
 * tests/security/allowed-tools.test.ts
 *
 * ADR 0013, section 6: MCP_ALLOWED_TOOLS narrows a deployment to the tools and actions it is for, and
 * to the resources that return the same rows. The list only takes away. Calls outside it are refused,
 * reach no SAP system and are audited; a name this server doesn't have stops the start.
 */

import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createServer } from "../../src/app.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { isAllowed } from "../../src/core/access.js";
import { DOMAIN_MANIFEST } from "../../src/core/domains.js";
import { loadDomainModule } from "../../src/core/registry.js";
import { DEFAULT_TOOL_POLICY, defineTool, runToolCall } from "../../src/core/tools.js";
import { CHARACTERIZATION_ENV, connectHarness, textOf, type ConnectedHarness } from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";
import { expectRefused } from "../support/refused.js";
import { spawnEntry } from "../support/spawn-entry.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

const allowed = (list: string) => parseEnvConfig({ MCP_ALLOWED_TOOLS: list }).allowedTools;

type Env = Record<string, string | undefined>;

async function offered(list: string, env: Env = {}, serverOptions?: Record<string, unknown>) {
  await h?.close();
  const all = Object.entries<string | undefined>({ ...CHARACTERIZATION_ENV, MCP_ALLOWED_TOOLS: list, ...env });
  const set = all.filter((entry): entry is [string, string] => entry[1] !== undefined);
  h = await connectHarness(Object.fromEntries(set), { serverOptions });
  // A server that offers no tool has no tool list.
  const tools = h.client.getServerCapabilities()?.tools ? (await h.client.listTools()).tools : [];
  const resources = h.client.getServerCapabilities()?.resources ? (await h.client.listResources()).resources : [];
  const find = (name: string) => tools.find((tool) => tool.name === name);
  return {
    names: tools.map(({ name }) => name).sort(),
    tool: find,
    actions: (name: string) =>
      (find(name)?.inputSchema.properties?.["action"] as { enum?: string[] } | undefined)?.enum,
    resources: resources.map(({ uri }) => uri).sort(),
  };
}

describe("the setting", () => {
  it("is off unless it names something", () => {
    expect(parseEnvConfig({}).allowedTools).toBeUndefined();
    expect(allowed("")).toBeUndefined();
    expect(isAllowed(undefined, "sap_cpi_get_entity")).toBe(true);
  });

  it("takes tools with all their actions, and single actions", () => {
    const list = allowed(
      " sap_cpi_get_process_health,sap_cpi_manage_package:get , sap_cpi_manage_package:list_artifacts,",
    );
    expect(list).toEqual(
      new Map<string, unknown>([
        ["sap_cpi_get_process_health", "all"],
        ["sap_cpi_manage_package", new Set(["get", "list_artifacts"])],
      ]),
    );
    expect(isAllowed(list, "sap_cpi_get_process_health")).toBe(true);
    expect(isAllowed(list, "sap_cpi_manage_package", "get")).toBe(true);
    for (const action of ["delete", undefined, 1, ["get"]]) {
      expect(isAllowed(list, "sap_cpi_manage_package", action), String(action)).toBe(false);
    }
    expect(isAllowed(list, "sap_cpi_get_entity")).toBe(false);
  });

  it.each(["sap_cpi_manage_package,sap_cpi_manage_package:get", "sap_cpi_manage_package:get,sap_cpi_manage_package"])(
    "allows every action of a tool that also stands on its own: %s",
    (list) => expect(allowed(list)).toEqual(new Map([["sap_cpi_manage_package", "all"]])),
  );

  it.each([
    ["nothing but separators", " , ", /names no tool/],
    ["another form of name", "sap_cpi_get_entity,s3cr3t-Value", /entry 2 /],
    ["an empty action", "sap_cpi_manage_package:", /entry 1 /],
    ["two actions in one entry", "sap_cpi_manage_package:get:list", /entry 1 /],
    ["another separator", "sap_cpi_get_entity;sap_cpi_manage_package", /entry 1 /],
  ])("refuses %s without repeating it", (_case, list, reason) => {
    const parse = () => allowed(list);
    expect(parse).toThrow(reason);
    expect(parse).toThrow(/MCP_ALLOWED_TOOLS/);
    expect(parse).not.toThrow(/s3cr3t/);
  });

  it("can name each action of each tool: every `action` parameter is a required list of values", async () => {
    for (const entry of DOMAIN_MANIFEST) {
      for (const { name, access, inputSchema } of (await loadDomainModule(entry)).tools) {
        const action = (inputSchema as Record<string, unknown>)["action"];
        if (action) expect(action, name).toBeInstanceOf(z.ZodEnum);
        if ("field" in access) expect(access.field, name).toBe("action");
      }
    }
  });
});

describe("with a list, a deployment offers", () => {
  const MONITORING = [
    "sap_cpi_get_process_health",
    "sap_cpi_get_message_processing_logs",
    "sap_cpi_manage_runtime_artifact:list",
    "sap_cpi_manage_runtime_artifact:get_status",
  ].join(",");

  it("those tools and actions, and the resources that return the same rows", async () => {
    const all = await offered("");
    expect(all.names).toHaveLength(57);
    expect(all.resources).toHaveLength(21);
    const health = all.tool("sap_cpi_get_process_health");

    const few = await offered(MONITORING);
    expect(few.names).toEqual([
      "sap_cpi_get_message_processing_logs",
      "sap_cpi_get_process_health",
      "sap_cpi_manage_runtime_artifact",
    ]);
    // A tool named on its own is offered as it is.
    expect(few.tool("sap_cpi_get_process_health")).toEqual(health);
    // One with some of its actions says so, and its annotations describe what is left.
    expect(few.actions("sap_cpi_manage_runtime_artifact")).toEqual(["list", "get_status"]);
    expect(few.tool("sap_cpi_manage_runtime_artifact")).toMatchObject({
      description: expect.stringContaining("Not available to this caller: get_error_info, undeploy.") as string,
      annotations: { readOnlyHint: true },
    });
    expect(few.resources).toEqual(["sap://cpi/failed-messages", "sap://cpi/runtime-artifacts"]);
    // Prompts are texts and stay.
    expect((await h!.client.listPrompts()).prompts).toHaveLength(17);
  });

  it("single actions of tools that only read as well", async () => {
    const few = await offered("sap_oc_manage_connector:get,sap_eic_manage_message_store:get_entry_payload");
    expect(few.actions("sap_oc_manage_connector")).toEqual(["get"]);
    expect(few.actions("sap_eic_manage_message_store")).toEqual(["get_entry_payload"]);
    // Neither returns a whole list, so neither opens a resource.
    expect(few.resources).toEqual([]);
  });

  it("the same with MCP_TOOL_VISIBILITY=all, which is about the caller's rights", async () => {
    const few = await offered(MONITORING, { MCP_TOOL_VISIBILITY: "all", MCP_TOOL_PROFILE: "read-only" });
    expect(few.names).toHaveLength(3);
    expect(few.actions("sap_cpi_manage_runtime_artifact")).toEqual(["list", "get_status"]);
    expect(few.resources).toHaveLength(2);
  });

  it("nothing that another setting or the caller's token rules out", async () => {
    const list =
      "sap_export_get,sap_em_consume_message,sap_em_publish_message,sap_apim_manage_proxy:get,sap_apim_manage_proxy:delete";
    expect((await offered(list)).names).toHaveLength(4);
    expect((await offered(list, { MCP_ENABLE_EXPORT_TOOL: "false" })).names).not.toContain("sap_export_get");
    expect((await offered(list, { MCP_ALLOW_PAYLOAD_ACCESS: "false" })).names).not.toContain("sap_em_consume_message");
    const readOnly = await offered(list, { MCP_TOOL_PROFILE: "read-only" });
    expect(readOnly.names).toEqual(["sap_apim_manage_proxy", "sap_export_get"]);
    expect(readOnly.actions("sap_apim_manage_proxy")).toEqual(["get"]);
    const readToken = await offered(list, {}, { enforceScopes: true, grantedScopes: ["sap.read"] });
    expect(readToken.names).toEqual(readOnly.names);
    // The service isn't configured: its tools exist, and this deployment doesn't have them.
    expect((await offered(list, { SAP_APIM_URL: undefined })).names).not.toContain("sap_apim_manage_proxy");
  });

  it("no tool that a setting has to turn on, without that setting", async () => {
    const list = "sap_cpi_list_ended_messages,sap_cpi_get_process_health";
    expect((await offered(list)).names).toEqual(["sap_cpi_get_process_health", "sap_cpi_list_ended_messages"]);
    for (const off of [undefined, "false"]) {
      const { names } = await offered(list, { MCP_ENABLE_MESSAGE_LIST: off });
      expect(names).toEqual(["sap_cpi_get_process_health"]);
    }
  });
});

describe("a call outside the list", () => {
  it("is refused, sends nothing to SAP and is audited", async () => {
    const out = captureStderr();
    try {
      await offered("sap_cpi_manage_package:get,sap_cpi_manage_security_material:list");
      const call = (name: string, args: Record<string, unknown>) =>
        expectRefused(h!.client.callTool({ name, arguments: args }));
      await expect(call("sap_cpi_query_entities", { entity: "UserCredentials" })).resolves.toBe("protocol");
      await expect(call("sap_cpi_manage_package", { action: "delete", packageId: "P1" })).resolves.toBe("result");
      await expect(
        call("sap_cpi_manage_security_material", { action: "get", category: "keystore_entries", id: "acme" }),
      ).resolves.toBe("result");
      await expect(call("sap_export_get", { domain: "cloud-integration", path: "/x" })).resolves.toBe("protocol");
      await expect(h!.client.readResource({ uri: "sap://cpi/packages" })).rejects.toThrow(/not found/i);
      expect(h!.recorder.calls).toHaveLength(0);
      // What the list has still works.
      await h!.client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "P1" } });
      expect(h!.recorder.calls.filter(({ kind }) => kind === "api")).toHaveLength(1);
    } finally {
      out.restore();
    }
    const denied = { outcome: "denied", errorCode: "FORBIDDEN_BY_PROFILE", offered: false };
    expect(out.events("audit")).toEqual([
      expect.objectContaining({ ...denied, toolName: "sap_cpi_query_entities", access: "read" }),
      expect.objectContaining({ ...denied, toolName: "sap_cpi_manage_package", action: "delete" }),
      expect.objectContaining({ ...denied, toolName: "sap_cpi_manage_security_material", access: "read" }),
      expect.objectContaining({ ...denied, toolName: "sap_export_get", access: "read" }),
    ]);
  });

  it("is refused by the check of each call too, whatever the caller's token allows", async () => {
    let handled = 0;
    const tool = defineTool({
      name: "sap_test_manage_thing",
      description: "Manage a thing",
      access: { field: "action", actions: { get: "read", delete: "destructive" } },
      inputSchema: { action: z.enum(["get", "delete"]) },
      identifiers: {},
      handler: (_args, ctx) => {
        handled++;
        return Promise.resolve(ctx.ok({}));
      },
    });
    const run = (action: "get" | "delete", list: string) =>
      runToolCall(tool, { action }, undefined, {
        resolveClient: () => {
          throw new Error("not used");
        },
        policy: { ...DEFAULT_TOOL_POLICY, enforceScopes: true, allowedTools: allowed(list) },
      });
    const refused = await run("delete", "sap_test_manage_thing:get");
    expect(refused.isError).toBe(true);
    // The list comes first: a caller without any scope learns nothing about scopes.
    expect(textOf(refused)).toBe(
      '[FORBIDDEN_BY_PROFILE] "sap_test_manage_thing" (action "delete") is not among the tools of this deployment (MCP_ALLOWED_TOOLS).',
    );
    expect(textOf(await run("get", "sap_test_other"))).toMatch(/^\[FORBIDDEN_BY_PROFILE\]/);
    expect(textOf(await run("get", "sap_test_manage_thing:get"))).toMatch(/^\[INSUFFICIENT_SCOPE\]/);
    expect(handled).toBe(0);
  });
});

describe("a name that this server doesn't have", () => {
  const start = (list: string) =>
    createServer({ config: parseEnvConfig({ SAP_CPI_URL: "https://acme.example.test", MCP_ALLOWED_TOOLS: list }) });

  it("stops the start, with all such names in one message", async () => {
    await expect(
      start(
        "sap_cpi_get_proces_health,sap_cpi_manage_package:remove,sap_cpi_manage_package:get,sap_cpi_get_entity:get,sap_export_get:json",
      ),
    ).rejects.toThrow(
      [
        "MCP_ALLOWED_TOOLS names what this server doesn't have:",
        '  • "sap_cpi_get_proces_health" is not a tool',
        '  • "sap_cpi_manage_package" has no action "remove"; it has get, create, update, delete, list_artifacts',
        '  • "sap_cpi_get_entity" has no actions, so it stands on its own',
        '  • "sap_export_get" has no actions, so it stands on its own',
      ].join("\n"),
    );
  });

  it("is not one of a service that isn't configured, or of the export tool", async () => {
    const server = await start("sap_apim_get_analytics,sap_oc_manage_hub:list,sap_export_get,sap_cpi_get_entity");
    await server.close();
  });

  it("is not a tool that a setting has to turn on, but the start says that it isn't there", async () => {
    const named = "sap_cpi_list_ended_messages,sap_cpi_get_entity";
    const messages = async (env: Record<string, string>) => {
      const out = captureStderr();
      try {
        const config = { SAP_CPI_URL: "https://acme.example.test", LOG_LEVEL: "info", ...env };
        await (await createServer({ config: parseEnvConfig(config) })).close();
      } finally {
        out.restore();
      }
      const mentions = out.events("server.lifecycle").map(({ message }) => String(message));
      return mentions.filter((message) => message.includes("sap_cpi_list_ended_messages"));
    };
    expect(await messages({ MCP_ALLOWED_TOOLS: named })).toEqual([
      "sap_cpi_list_ended_messages: MCP_ALLOWED_TOOLS names it, but it isn't there without MCP_ENABLE_MESSAGE_LIST=true.",
    ]);
    expect(await messages({ MCP_ALLOWED_TOOLS: named, MCP_ENABLE_MESSAGE_LIST: "true" })).toEqual([]);
    // Without a list nobody has asked for it.
    expect(await messages({})).toEqual([]);
  });

  it("ends both commands before they serve anyone", async () => {
    const env = { SAP_CPI_URL: "https://acme.example.test", MCP_ALLOWED_TOOLS: "sap_cpi_get_entty" };
    const entries = await Promise.all([
      spawnEntry("src/index.ts", env),
      spawnEntry("src/streamable-http.ts", { ...env, MCP_ALLOW_UNAUTHENTICATED: "true" }),
    ]);
    for (const { exited, stdout, stderr } of entries) {
      expect(await exited).toBe(1);
      expect(stdout()).toBe("");
      expect(stderr()).toMatch(/"event":"server\.fatal".*sap_cpi_get_entty/);
      expect(stderr()).not.toMatch(/server\.(started|listening)/);
    }
  }, 30_000);
});
