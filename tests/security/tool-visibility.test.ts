/**
 * tests/security/tool-visibility.test.ts
 *
 * ADR 0013: a caller is offered only the tools and actions it may use. The list follows the tool
 * profile, the scopes of the caller's token and the payload switch; MCP_TOOL_VISIBILITY=all lists
 * everything again. Calls to what is not offered are refused, reach no SAP system and are audited.
 */

import { describe, it, expect, afterEach } from "vitest";
import { z } from "zod";
import { connectHarness, textOf, CHARACTERIZATION_ENV, type ConnectedHarness } from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";
import {
  DEFAULT_SCOPES,
  grantedLevel,
  restrictAccess,
  UNLIMITED_ACCESS,
  type AccessSpec,
} from "../../src/core/access.js";
import { offersCall, removedNote, restrictTool } from "../../src/core/visibility.js";
import { McpServer } from "@modelcontextprotocol/server";
import { expectRefused } from "../support/refused.js";
import {
  accessLimits,
  auditUnofferedCalls,
  defineTool,
  registerTool,
  DEFAULT_TOOL_POLICY,
} from "../../src/core/tools.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: { properties?: Record<string, { enum?: string[]; default?: unknown }>; required?: string[] };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

async function listed(env: Record<string, string>, serverOptions?: Record<string, unknown>) {
  // Each server puts its settings back when it closes. Two open ones would leave some behind.
  await h?.close();
  h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env }, { serverOptions });
  const tools = (await h.client.listTools()).tools as unknown as ListedTool[];
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  return {
    names: tools.map((tool) => tool.name),
    tool: (name: string) => byName.get(name),
    actions: (name: string, field = "action") => byName.get(name)?.inputSchema.properties?.[field]?.enum,
  };
}

const PAYLOAD_OFF = { MCP_ALLOW_PAYLOAD_ACCESS: "false" };

describe("tool list: tool profile", () => {
  it("lists every tool and action in the full profile", async () => {
    const all = await listed({});
    expect(all.names).toHaveLength(58);
    expect(all.actions("sap_cpi_manage_package")).toEqual(["get", "create", "update", "delete", "list_artifacts"]);
    expect(all.tool("sap_cpi_manage_package")?.description).not.toContain("Not available to this caller");
  });

  it("lists only read tools and read actions in the read-only profile", async () => {
    const readOnly = await listed({ MCP_TOOL_PROFILE: "read-only" });
    // Tools without any read action are gone.
    for (const name of ["sap_em_publish_message", "sap_em_consume_message", "sap_em_acknowledge_message"]) {
      expect(readOnly.names, name).not.toContain(name);
    }
    // Tools with read and write actions keep the read ones.
    expect(readOnly.actions("sap_cpi_manage_package")).toEqual(["get", "list_artifacts"]);
    const tool = readOnly.tool("sap_cpi_manage_package");
    expect(tool?.description).toContain("Not available to this caller: create, update, delete.");
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true });
    expect(tool?.annotations?.destructiveHint).not.toBe(true);
    // Every listed tool is read-only by annotation.
    const { tools } = await h!.client.listTools();
    expect(tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name)).toEqual([]);
    expect(tools.length).toBeLessThan(52);
  });

  it("lists everything in the read-only profile with MCP_TOOL_VISIBILITY=all", async () => {
    const all = await listed({ MCP_TOOL_PROFILE: "read-only", MCP_TOOL_VISIBILITY: "all" });
    expect(all.names).toHaveLength(58);
    expect(all.actions("sap_cpi_manage_package")).toContain("delete");
  });
});

describe("tool list: payload access", () => {
  it("leaves out payload tools and payload actions while payload access is off", async () => {
    const off = await listed(PAYLOAD_OFF);
    expect(off.names).not.toContain("sap_em_consume_message");
    expect(off.names).toHaveLength(57);
    const store = off.actions("sap_eic_manage_message_store") ?? [];
    expect(store.length).toBeGreaterThan(0);
    expect(store).not.toContain("get_entry_payload");
    expect(store).not.toContain("get_attachment_payload");
    expect(off.actions("sap_eic_manage_data_stores")).not.toContain("get_entry_payload");
    expect(off.actions("sap_eic_manage_data_stores")).not.toContain("get_variable_payload");
    expect(off.actions("sap_eic_manage_messaging_queues")).not.toContain("get_message_payload");
    expect(off.tool("sap_eic_manage_message_store")?.description).toContain(
      "Not available to this caller: get_entry_payload, get_attachment_payload.",
    );
  });

  it("lists them with MCP_ALLOW_PAYLOAD_ACCESS=true", async () => {
    const on = await listed({ MCP_ALLOW_PAYLOAD_ACCESS: "true" });
    expect(on.names).toContain("sap_em_consume_message");
    expect(on.actions("sap_eic_manage_message_store")).toContain("get_entry_payload");
    expect(on.actions("sap_eic_manage_messaging_queues")).toContain("get_message_payload");
  });

  it("payload access is off unless it is set", async () => {
    const { MCP_ALLOW_PAYLOAD_ACCESS: _unset, ...env } = CHARACTERIZATION_ENV;
    h = await connectHarness(env);
    const names = (await h.client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("sap_em_consume_message");
  });
});

describe("tool list: content of artifacts", () => {
  const READ = "sap_cpi_read_artifact_content";
  const CHANGE = "sap_cpi_change_artifact_content";
  const PLAN = "sap_plan_change";
  const READS_OFF = { MCP_ALLOW_CONTENT_READS: "false" };
  const WRITES = {
    MCP_ALLOW_CONTENT_WRITES: "true",
    MCP_WRITE_PACKAGES: "acme",
    MCP_LANDSCAPE: "dev",
    MCP_ALLOWED_TOOLS: [READ, CHANGE, PLAN].join(","),
  };

  it("has each tool for it only with its own setting", async () => {
    const off = await listed({ ...READS_OFF, MCP_TOOL_VISIBILITY: "all" });
    expect(off.names).not.toContain(READ);
    expect(off.names).not.toContain(CHANGE);
    expect(off.actions(PLAN, "tool")).not.toContain(CHANGE);
    expect((await listed({ ...READS_OFF, ...WRITES })).names).toEqual([CHANGE, PLAN]);
    expect((await listed(WRITES)).names).toEqual([READ, CHANGE, PLAN]);
  });

  it("asks for the right scope to change it", async () => {
    const withScope = async (scope: string) => {
      const { names, actions, tool } = await listed(WRITES, { enforceScopes: true, grantedScopes: [scope] });
      return { names, actions: actions(CHANGE), annotations: tool(CHANGE)?.annotations };
    };
    expect((await withScope("sap.read")).names).toEqual([READ, PLAN]);
    const write = await withScope("sap.write");
    expect(write.actions).toEqual(["create", "add_resource", "set_parameter", "save_version"]);
    expect(write.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    const all = await withScope("sap.destructive");
    expect(all.actions).toHaveLength(6);
    expect(all.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });

  it("lets a deployment that only reads plan a change of it", async () => {
    const env = { ...WRITES, MCP_TOOL_PROFILE: "read-only", MCP_ALLOWED_TOOLS: "" };
    const planning = await listed(env);
    expect(planning.names).not.toContain(CHANGE);
    expect(planning.actions(PLAN, "tool")).toContain(CHANGE);
  });
});

describe("tool list: scopes of the caller's token", () => {
  const withScopes = (scopes: string[], env: Record<string, string> = {}) =>
    listed(env, { enforceScopes: true, grantedScopes: scopes });

  it("a read token is offered read tools and read actions only", async () => {
    const read = await withScopes(["sap.read"]);
    expect(read.names).not.toContain("sap_em_publish_message");
    expect(read.actions("sap_cpi_manage_package")).toEqual(["get", "list_artifacts"]);
    expect(read.names).toContain("sap_cpi_summarize_failures");
  });

  it("a write token is offered write actions but nothing destructive", async () => {
    const write = await withScopes(["sap.write"]);
    expect(write.names).toContain("sap_em_publish_message");
    expect(write.actions("sap_cpi_manage_package")).toEqual(["get", "create", "update", "list_artifacts"]);
    expect(write.names).not.toContain("sap_em_acknowledge_message");
  });

  it("a destructive token is offered everything", async () => {
    const full = await withScopes(["sap.destructive"]);
    expect(full.names).toHaveLength(58);
    expect(full.actions("sap_cpi_manage_package")).toContain("delete");
  });

  it("scopes never widen the read-only profile or the payload switch", async () => {
    const limited = await withScopes(["sap.destructive"], { MCP_TOOL_PROFILE: "read-only", ...PAYLOAD_OFF });
    expect(limited.actions("sap_cpi_manage_package")).toEqual(["get", "list_artifacts"]);
    expect(limited.actions("sap_eic_manage_message_store")).not.toContain("get_entry_payload");
  });

  it("scopes do not shape the list when scope enforcement is off", async () => {
    const open = await listed({}, { grantedScopes: ["sap.read"] });
    expect(open.names).toHaveLength(58);
  });

  it("still checks every call against the scopes of its own request", async () => {
    // The list was built for a destructive token; this call arrives without any scope.
    await withScopes(["sap.destructive"]);
    const result = await h!.client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "delete", packageId: "P1" },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("[INSUFFICIENT_SCOPE]");
    expect(h!.recorder.calls).toHaveLength(0);
  });
});

describe("calls to tools and actions that are not offered", () => {
  it("refuses an action left out of the list, sends nothing to SAP and writes an audit record", async () => {
    const out = captureStderr();
    try {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_TOOL_PROFILE: "read-only" });
      const result = await h.client.callTool({
        name: "sap_cpi_manage_package",
        arguments: { action: "delete", packageId: "P1", description: "never recorded" },
      });
      expect(result.isError).toBe(true);
      expect(h.recorder.calls).toHaveLength(0);
    } finally {
      out.restore();
    }
    expect(out.events("audit")).toEqual([
      expect.objectContaining({
        toolName: "sap_cpi_manage_package",
        action: "delete",
        access: "destructive",
        outcome: "denied",
        errorCode: "FORBIDDEN_BY_PROFILE",
        offered: false,
        subject: "unauthenticated",
        domain: "cloud-integration",
        targets: { packageId: "P1" },
      }),
    ]);
  });

  it("refuses a tool left out of the list and audits the attempt", async () => {
    const out = captureStderr();
    try {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, ...PAYLOAD_OFF });
      // The tool is unknown to this caller: the protocol layer answers, no tool code runs.
      await expect(
        expectRefused(h.client.callTool({ name: "sap_em_consume_message", arguments: { queueName: "Q1" } })),
      ).resolves.toBe("protocol");
      expect(h.recorder.calls).toHaveLength(0);
    } finally {
      out.restore();
    }
    expect(out.events("audit")).toEqual([
      expect.objectContaining({
        toolName: "sap_em_consume_message",
        outcome: "denied",
        errorCode: "PAYLOAD_ACCESS_DISABLED",
        offered: false,
        targets: { queueName: "Q1" },
      }),
    ]);
  });

  it("refuses a tool that a setting has to turn on, whatever else is allowed, and audits the attempt", async () => {
    const tool = "sap_cpi_list_ended_messages";
    const MCP_ALLOWED_TOOLS = `${tool},sap_cpi_get_entity`;
    const settings = { MCP_ENABLE_MESSAGE_LIST: "false", MCP_TOOL_VISIBILITY: "all", MCP_ALLOWED_TOOLS };
    const out = captureStderr();
    try {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, ...settings });
      expect((await h.client.listTools()).tools.map(({ name }) => name)).toEqual(["sap_cpi_get_entity"]);
      await expect(expectRefused(h.client.callTool({ name: tool, arguments: { top: 1000 } }))).resolves.toBe(
        "protocol",
      );
      expect(h.recorder.calls).toHaveLength(0);
    } finally {
      out.restore();
    }
    expect(out.events("audit")).toEqual([
      expect.objectContaining({ toolName: tool, outcome: "denied", errorCode: "NOT_OFFERED", offered: false }),
    ]);
  });

  it("writes no such record for calls that are offered or for unknown tools", async () => {
    const out = captureStderr();
    try {
      h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_TOOL_PROFILE: "read-only" });
      await h.client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "get", packageId: "P1" } });
      await h.client.callTool({ name: "no_such_tool", arguments: {} }).catch(() => undefined);
    } finally {
      out.restore();
    }
    expect(out.events("audit")).toEqual([]);
  });
});

describe("a session whose list was built for fewer rights than a later request has", () => {
  it("audits the call as NOT_OFFERED and ignores other messages", () => {
    const audits: Array<Record<string, unknown>> = [];
    const server = new McpServer({ name: "t", version: "1" });
    const definition = defineTool({
      name: "manage_thing",
      description: "Manage a thing",
      access: { field: "action", actions: { get: "read", delete: "destructive" } },
      inputSchema: { action: z.enum(["get", "delete"]), id: z.string().optional() },
      identifiers: { id: "targets.id" },
      handler: () => Promise.resolve({ content: [] }),
    });
    const policy = { ...DEFAULT_TOOL_POLICY, enforceScopes: true, grantedScopes: ["sap.read"] };
    const registered = registerTool(
      server,
      {
        resolveClient: () => {
          throw new Error("not used");
        },
        policy,
        domain: "test",
        telemetry: { audit: (fields) => audits.push(fields) },
      },
      definition,
    );
    expect(registered).toBe(true);

    const call = (args: unknown, id: unknown = 7) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "manage_thing", arguments: args },
    });
    const full = { token: "t", clientId: "app", scopes: ["sap.destructive"], extra: { subject: "alice" } };
    // The request's own token would allow the call; the session's list does not offer it. Arguments that the tool
    // doesn't have name no target.
    const invented = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`x${i}`, "y"]));
    auditUnofferedCalls(server, call({ ...invented, action: "delete", id: "X" }), full, "session-1");
    // Offered calls, other methods, other servers and malformed messages are not recorded.
    auditUnofferedCalls(server, call({ action: "get" }), full);
    auditUnofferedCalls(server, { jsonrpc: "2.0", id: 8, method: "tools/list" }, full);
    auditUnofferedCalls(server, [null, "text", call(undefined, { odd: true })], full);
    auditUnofferedCalls(new McpServer({ name: "other", version: "1" }), call({ action: "delete" }), full);

    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      subject: "alice",
      clientId: "app",
      toolName: "manage_thing",
      action: "delete",
      access: "destructive",
      outcome: "denied",
      errorCode: "NOT_OFFERED",
      offered: false,
      requestId: "7",
    });
    expect(audits[0]?.["targets"]).toEqual({ id: "X" });
    expect(audits[0]?.["sessionId"]).toMatch(/^[0-9a-f]{16}$/);
    expect(audits[0]?.["correlationId"]).toBe(`${String(audits[0]?.["sessionId"])}.7`);
  });
});

describe("access limits", () => {
  const actions: AccessSpec = {
    field: "action",
    actions: { list: "read", get_payload: "read", create: "write", delete: "destructive" },
    payload: { field: "action", values: ["get_payload"] },
  };

  it("derives the limits from profile, scopes and the payload switch", () => {
    expect(accessLimits(DEFAULT_TOOL_POLICY)).toEqual({ maxLevel: "destructive", payload: false });
    expect(accessLimits({ ...DEFAULT_TOOL_POLICY, profile: "read-only", payloadAccess: true })).toEqual({
      maxLevel: "read",
      payload: true,
    });
    const scoped = { ...DEFAULT_TOOL_POLICY, enforceScopes: true };
    expect(accessLimits({ ...scoped, grantedScopes: ["sap.write"] }).maxLevel).toBe("write");
    expect(accessLimits({ ...scoped, grantedScopes: ["other"] }).maxLevel).toBe("read");
    // Without the caller's scopes (a server that is built before a caller is known) nothing is narrowed.
    expect(accessLimits(scoped).maxLevel).toBe("destructive");
  });

  it("maps granted scopes to the highest level they cover", () => {
    expect(grantedLevel(["sap.destructive"], DEFAULT_SCOPES)).toBe("destructive");
    expect(grantedLevel(["sap.read", "sap.write"], DEFAULT_SCOPES)).toBe("write");
    expect(grantedLevel(["sap.read"], DEFAULT_SCOPES)).toBe("read");
    expect(grantedLevel([], DEFAULT_SCOPES)).toBeUndefined();
  });

  it("removes actions above the level and payload actions", () => {
    const read = restrictAccess(actions, { maxLevel: "read", payload: false });
    expect(read?.spec).toMatchObject({ actions: { list: "read" } });
    expect([...(read?.removed.get("action") ?? [])].sort()).toEqual(["create", "delete", "get_payload"]);
    expect(restrictAccess(actions, UNLIMITED_ACCESS)?.removed.size).toBe(0);
    expect(restrictAccess({ level: "write" }, { maxLevel: "read", payload: true })).toBeUndefined();
    expect(
      restrictAccess({ level: "read", payload: true }, { maxLevel: "destructive", payload: false }),
    ).toBeUndefined();
    expect(
      restrictAccess({ classify: () => "write", levels: ["read", "write"] }, { maxLevel: "read", payload: true })?.spec,
    ).toMatchObject({ levels: ["read"] });
    expect(
      restrictAccess({ classify: () => "write", levels: ["write"] }, { maxLevel: "read", payload: true }),
    ).toBeUndefined();
  });

  it("narrows the published schema and keeps descriptions, optionality and usable defaults", () => {
    const inputSchema = {
      action: z.enum(["list", "get_payload", "create", "delete"]).optional().default("list").describe("What to do"),
      id: z.string().optional(),
    };
    const view = restrictTool(
      { name: "manage_thing", inputSchema, access: actions },
      { maxLevel: "read", payload: false },
    );
    const schema = z.object(view!.inputSchema);
    expect(schema.parse({})).toEqual({ action: "list" });
    expect(schema.safeParse({ action: "delete" }).success).toBe(false);
    expect(view!.inputSchema["action"]?.description).toBe("What to do");
    expect(offersCall(view!, { action: "list" })).toBe(true);
    expect(offersCall(view!, { action: "delete" })).toBe(false);
    expect(offersCall(view!, {})).toBe(true);
    expect(removedNote(view!)).toBe(" Not available to this caller: get_payload, create, delete.");

    // A default that is no longer offered is dropped, so the caller has to choose.
    const writeDefault = { action: z.enum(["list", "create"]).default("create") };
    const narrowed = restrictTool(
      {
        name: "manage_thing",
        inputSchema: writeDefault,
        access: { field: "action", actions: { list: "read", create: "write" } },
      },
      { maxLevel: "read", payload: true },
    );
    expect(z.object(narrowed!.inputSchema).safeParse({}).success).toBe(false);
    expect(z.object(narrowed!.inputSchema).parse({ action: "list" })).toEqual({ action: "list" });

    // Nothing left: the tool is not offered.
    expect(
      restrictTool(
        {
          name: "manage_thing",
          inputSchema: { action: z.enum(["create"]) },
          access: { field: "action", actions: { create: "write" } },
        },
        { maxLevel: "read", payload: true },
      ),
    ).toBeUndefined();
    // Nothing removed: the definition's own schema is used.
    expect(restrictTool({ name: "manage_thing", inputSchema, access: actions }, UNLIMITED_ACCESS)?.inputSchema).toBe(
      inputSchema,
    );
    expect(removedNote(restrictTool({ name: "manage_thing", inputSchema, access: actions }, UNLIMITED_ACCESS)!)).toBe(
      "",
    );
  });
});
