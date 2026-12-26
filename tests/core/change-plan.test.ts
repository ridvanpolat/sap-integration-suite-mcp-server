/**
 * tests/core/change-plan.test.ts
 *
 * ADR 0021, sections 1 and 2: `sap_plan_change` shows what a change would meet in SAP and sends nothing
 * but GET. Its digest stands for exactly this change in this state.
 */

import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { stateReaderOf } from "../../src/core/change-plan/plan.js";
import { classifyAccess } from "../../src/core/access.js";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  textOf,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { generateCases, MANUAL_CASES, type ListedTool } from "../characterization/cases.js";
import { captureStderr, type CapturedStderr } from "../support/capture-stderr.js";
import { allTools } from "../support/tools.js";
import { zipOf } from "../support/zip.js";

type Fields = Record<string, unknown>;

interface Plan {
  readonly tool: string;
  readonly action?: string;
  readonly access: string;
  readonly service: string;
  readonly digest: string;
  readonly state: Fields & { readonly untrusted?: Fields };
  readonly impact: Fields;
  readonly notes?: readonly string[];
  readonly untrusted: { readonly arguments: Fields; readonly unknown_arguments?: readonly string[] };
}

const NOW = new Date("2026-12-26T12:00:00Z");
const DAY = 86_400_000;

let h: ConnectedHarness | undefined;
let stderr: CapturedStderr;

beforeAll(() => {
  stderr = captureStderr();
});
afterAll(() => stderr.restore());
afterEach(async () => {
  await h?.close();
  h = undefined;
});

const entity = (d: unknown) => Response.json({ d });
const list = (...results: unknown[]) => Response.json({ d: { results } });
const nothing = () => Response.json({ error: { message: { value: "Not found" } } }, { status: 404 });

/** Answers by the end of the decoded path. */
const sap =
  (answers: Record<string, () => Response>): StubResponder =>
  ({ url }) => {
    const path = decodeURIComponent(url.pathname);
    return Object.entries(answers).find(([end]) => path.endsWith(end))?.[1]();
  };

async function start(env: Record<string, string> = {}, options: Parameters<typeof connectHarness>[1] = {}) {
  await h?.close();
  h = await connectHarness({ ...CHARACTERIZATION_ENV, MCP_TENANT: "acme-prod", ...env }, options);
  return h;
}

const call = async (tool: string, args: Fields) =>
  h!.client.callTool({ name: "sap_plan_change", arguments: { tool, arguments: args } });

/** Requests to SAP itself, in the order they left. */
const requests = () =>
  h!.recorder.calls.filter(({ kind }) => kind !== "token").map(({ method, url }) => ({ method, url: new URL(url) }));

async function plan(tool: string, args: Fields, answers: Record<string, () => Response> = {}): Promise<Plan> {
  if (!h) await start();
  h!.recorder.calls.splice(0);
  h!.recorder.respondWith(sap(answers));
  const result = await call(tool, args);
  expect(result.isError, textOf(result)).not.toBe(true);
  const { item } = result.structuredContent as { item: Plan };
  // The text says the same, for clients that show nothing else.
  expect(JSON.parse(textOf(result))).toEqual(item);
  expect(requests().filter(({ method }) => method !== "GET")).toEqual([]);
  return item;
}

async function refusal(tool: string, args: Fields, answers: Record<string, () => Response> = {}): Promise<string> {
  if (!h) await start();
  h!.recorder.calls.splice(0);
  h!.recorder.respondWith(sap(answers));
  const result = await call(tool, args);
  expect(result.isError).toBe(true);
  expect(textOf(result)).not.toMatch(/[0-9a-f]{64}/);
  return textOf(result);
}

const [REQUEST, STATE] = [0, 1];
const half = ({ digest }: Plan, which: number) => digest.split(".")[which];

const DEPLOY = { action: "deploy", artifactId: "acme_orders" };
const archive = (content = "Bundle-Version: 1.0.7") => zipOf([{ path: "META-INF/MANIFEST.MF", content }]);

interface Flow {
  readonly saved?: () => Response;
  readonly content?: Buffer;
  readonly runtime?: () => Response;
  readonly messages?: () => Response;
}

const DEPLOYED = {
  Id: "acme_orders",
  Version: "1.0.6",
  Status: "STARTED",
  DeployedOn: `/Date(${NOW.getTime() - DAY})/`,
  DeployedBy: "somebody",
};

const flow = ({ saved, content = archive(), runtime, messages }: Flow = {}) => ({
  "/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='active')":
    saved ?? (() => entity({ Id: "acme_orders", Name: "Orders", Version: "1.0.7" })),
  "/$value": () => new Response(Uint8Array.from(content)),
  "/IntegrationRuntimeArtifacts('acme_orders')": runtime ?? (() => entity(DEPLOYED)),
  "/ServiceEndpoints": () =>
    list({
      Name: "acme_orders",
      Protocol: "REST",
      EntryPoints: { results: [{ Url: "https://acme.example.test/in" }] },
    }),
  "/MessageProcessingLogs/$count":
    messages ?? (() => new Response("1840", { headers: { "content-type": "text/plain" } })),
});

describe("the plan of a deployment", () => {
  it("shows what is saved, what runs and what it would touch", async () => {
    const found = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow());
    expect(found).toMatchObject({
      schema: "change-plan/v1",
      tool: "sap_cpi_manage_designtime_artifact",
      action: "deploy",
      access: "destructive",
      service: "cloud-integration",
      impact: { inbound_endpoints: 1, messages_24h: 1840, status: "STARTED" },
      untrusted: { arguments: { action: "deploy", artifactId: "acme_orders", version: "active" } },
    });
    expect(found.state).toEqual({
      checked: true,
      exists: true,
      content_hash: expect.stringMatching(/^[0-9a-f]{64}$/) as string,
      deployed_at: new Date(NOW.getTime() - DAY).toISOString(),
      untrusted: { saved_version: "1.0.7", deployed_version: "1.0.6" },
    });
    expect(found.digest).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{64}$/);
    expect(found).not.toHaveProperty("notes");
    const count = requests().find(({ url }) => url.pathname.endsWith("/$count"));
    expect(count?.url.searchParams.get("$filter")).toMatch(
      /^IntegrationFlowName eq 'acme_orders' and LogStart ge datetime'/,
    );
  });

  it("has a digest that anybody can compute: SHA-256 of the state in canonical form", async () => {
    const { state, digest } = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow({ runtime: nothing }));
    const canonical = `{"checked":true,"content_hash":"${state["content_hash"] as string}","exists":true,"untrusted":{"saved_version":"1.0.7"}}`;
    expect(digest.split(".")[STATE]).toBe(createHash("sha256").update(canonical).digest("hex"));
  });

  it("stays the same for the same change in the same state, whatever goes through the flow meanwhile", async () => {
    const before = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow());
    const messages = () => new Response("9999", { headers: { "content-type": "text/plain" } });
    const runtime = () => entity({ ...DEPLOYED, Status: "ERROR" });
    const after = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow({ messages, runtime }));
    expect(after.impact).not.toEqual(before.impact);
    expect(after.digest).toBe(before.digest);
  });

  it.each<[string, Flow]>([
    ["another version is saved", { saved: () => entity({ Version: "1.0.8" }) }],
    ["the content differs under the same version", { content: archive("Bundle-Version: 1.0.7 ") }],
    ["another version runs", { runtime: () => entity({ ...DEPLOYED, Version: "1.0.5" }) }],
    [
      "the same version was deployed again",
      { runtime: () => entity({ ...DEPLOYED, DeployedOn: `/Date(${NOW.getTime()})/` }) },
    ],
    ["nothing runs any more", { runtime: nothing }],
  ])("has another second half once %s", async (_what, changed) => {
    const before = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow());
    const after = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow(changed));
    expect(half(after, REQUEST)).toBe(half(before, REQUEST));
    expect(half(after, STATE)).not.toBe(half(before, STATE));
  });

  it("has another first half for other arguments, another tenant and another address", async () => {
    const deploy = (args: Fields) => plan("sap_cpi_manage_designtime_artifact", args, flow());
    const plans = [
      await deploy(DEPLOY),
      await deploy({ ...DEPLOY, version: "1.0.7" }),
      await plan("sap_cpi_manage_runtime_artifact", { action: "undeploy", artifactId: "acme_orders" }, flow()),
    ];
    await start({ MCP_TENANT: "acme-test" });
    plans.push(await deploy(DEPLOY));
    await start({ SAP_CPI_URL: "https://other.example.test" });
    plans.push(await deploy(DEPLOY));
    expect(new Set(plans.map((found) => half(found, REQUEST))).size).toBe(plans.length);

    await start({ SAP_CPI_URL: "https://cpi.example.test/api/v1/" });
    expect((await deploy(DEPLOY)).digest).toBe(plans[0]?.digest);
    // A default that is written out is the same call.
    expect((await deploy({ version: "active", ...DEPLOY })).digest).toBe(plans[0]?.digest);
  });

  it("says what isn't known when SAP refuses the numbers, and keeps the digest", async () => {
    const whole = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow());
    const messages = () => Response.json({ error: "no" }, { status: 403 });
    const part = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow({ messages }));
    expect(part.impact).toEqual({});
    expect(part.notes).toEqual([expect.stringContaining("UPSTREAM_FORBIDDEN")]);
    expect(part.digest).toBe(whole.digest);
  });

  it.each<[string, Flow, string]>([
    ["SAP refuses a part of the state", { runtime: () => Response.json({}, { status: 403 }) }, "UPSTREAM_FORBIDDEN"],
    ["SAP fails", { saved: () => Response.json({}, { status: 500 }) }, "UPSTREAM_ERROR"],
    ["the content can't be read", { content: Buffer.from("<html>") }, "UPSTREAM_INVALID_RESPONSE"],
  ])("doesn't exist when %s", async (_what, changed, code) => {
    await start({ SAP_RETRY_MAX_ATTEMPTS: "1" });
    expect(await refusal("sap_cpi_manage_designtime_artifact", DEPLOY, flow(changed))).toContain(`[${code}]`);
  });
});

describe("the plan of any change", () => {
  it("names arguments that the tool doesn't know, because the call would drop them", async () => {
    const args = { action: "delete", packageId: "acme", dryRun: true };
    const found = await plan("sap_cpi_manage_package", args, { "/IntegrationPackages('acme')": nothing });
    expect(found.untrusted).toEqual({
      arguments: { action: "delete", packageId: "acme" },
      unknown_arguments: ["dryRun"],
    });
    expect(found.state).toEqual({ checked: true, exists: false });
  });

  it("masks secrets, and its digest covers the real ones", async () => {
    const entry = (value: string) => ({ action: "create_entry", mapName: "acme", keyName: "backend", value });
    const answers = { "name='backend')": () => entity({ map_name: "acme", name: "backend", value: "old-s3cret" }) };
    const one = await plan("sap_apim_manage_key_value_map", entry("s3cret-one"), answers);
    const two = await plan("sap_apim_manage_key_value_map", entry("s3cret-two"), answers);
    expect(JSON.stringify(one)).not.toMatch(/s3cret/);
    expect(one.untrusted.arguments["mapName"]).toBe("acme");
    expect(one.state.untrusted).toMatchObject({ name: "backend" });
    expect(one.notes).toHaveLength(2);
    expect(half(one, REQUEST)).not.toBe(half(two, REQUEST));
    expect(half(one, STATE)).toBe(half(two, STATE));
  });

  it("masks them also when results don't", async () => {
    await start({ MCP_REDACT_SECRETS: "false" });
    const args = { action: "create_entry", mapName: "acme", keyName: "backend", value: "s3cret" };
    expect(JSON.stringify(await plan("sap_apim_manage_key_value_map", args))).not.toContain("s3cret");
  });

  it("shortens long texts, and a change at their end still counts", async () => {
    const zip = (end: string) => ({ action: "import", contentZipBase64: `${"A".repeat(5_000)}${end}` });
    const one = await plan("sap_ia_manage_content", zip("QQ=="));
    const two = await plan("sap_ia_manage_content", zip("Qg=="));
    expect(JSON.stringify(one).length).toBeLessThan(1_500);
    expect(one.untrusted.arguments["contentZipBase64"]).toMatch(/^A{200}… \[5004 characters, SHA-256 [0-9a-f]{64}\]$/);
    expect(one.untrusted.arguments["contentZipBase64"]).not.toBe(two.untrusted.arguments["contentZipBase64"]);
    expect(half(one, REQUEST)).not.toBe(half(two, REQUEST));
    expect(one.state).toMatchObject({ checked: false, reason: expect.any(String) as string });
  });

  it("leaves out links and what changes by itself", async () => {
    const queue = (messageCount: number) => ({
      name: "orders",
      maxTtl: 0,
      messageCount,
      queueSizeInBytes: messageCount * 100,
      unacknowledgedMessageCount: messageCount,
    });
    const purge = (count: number) =>
      plan(
        "sap_em_manage_queue",
        { action: "purge", queueName: "orders" },
        { "/orders": () => Response.json(queue(count)) },
      );
    const [one, two] = [await purge(3), await purge(4)];
    expect(one.state).toEqual({ checked: true, exists: true, untrusted: { name: "orders", maxTtl: 0 } });
    expect(one.impact).toEqual({ messages: 3, size_bytes: 300 });
    expect(one.digest).toBe(two.digest);

    const product = {
      __metadata: { etag: "1" },
      name: "acme",
      apiProxies: { __deferred: { uri: "x" } },
      title: "Acme",
    };
    const answers = { "/APIProducts('acme')": () => entity(product) };
    const found = await plan("sap_apim_manage_product", { action: "publish", name: "acme" }, answers);
    expect(found.state.untrusted).toEqual({ name: "acme", title: "Acme" });
  });

  it("refuses arguments that have no canonical form", async () => {
    const args = { action: "delete", packageId: "acme\ud800" };
    expect(await refusal("sap_cpi_manage_package", args)).toMatch(/^\[INVALID_REQUEST\]/);
    expect(requests()).toEqual([]);
  });

  it("refuses what isn't a change, or not a valid one, before it asks SAP", async () => {
    expect(await refusal("sap_cpi_manage_package", { action: "get", packageId: "acme" })).toContain("only reads");
    expect(await refusal("sap_cpi_manage_package", { action: "delete" })).toMatch(/don't fit .*packageId/);
    expect(await refusal("sap_cpi_manage_designtime_artifact", { action: "deploy" })).toContain(
      "artifactId is required",
    );
    const url = { action: "create", subscriptionName: "a", queueName: "q", webhookUrl: "https://elsewhere.test/" };
    await start({ SAP_EM_WEBHOOK_ALLOWED_HOSTS: "hooks.example.test" });
    expect(await refusal("sap_em_manage_webhook_subscription", url)).toContain("elsewhere.test");
    expect(requests()).toEqual([]);
  });

  it("refuses an answer from the tool that would send no change", async () => {
    const cases = [...generateCases((await start()).client ? await listed() : []), ...MANUAL_CASES];
    const definitions = await allTools();
    for (const { tool, args } of cases) {
      const definition = definitions.find(({ name }) => name === tool);
      if (!definition || classifyAccess(definition.access, args) === "read") continue;
      const text = textOf(await call(tool, args));
      expect(text, tool).not.toContain("wouldn't change anything");
    }
  });
});

const listed = async () => (await h!.client.listTools()).tools as unknown as ListedTool[];

describe("the state of single objects", () => {
  const PACKAGE = "/IntegrationPackages('acme')";
  const deletion = { action: "delete", packageId: "acme" };
  const contents = (...flows: Fields[]) => ({
    [PACKAGE]: () => entity({ Id: "acme", Version: "1.0.0" }),
    [`${PACKAGE}/IntegrationDesigntimeArtifacts`]: () => list(...flows),
    [`${PACKAGE}/ScriptCollectionDesigntimeArtifacts`]: () => list({ Id: "tools", Version: "1.0.0" }),
  });

  it("covers what is in a package, in whatever order SAP lists it", async () => {
    const [a, b] = [
      { Id: "orders", Version: "1.0.1", Description: "x" },
      { Id: "invoices", Version: "1.0.2" },
    ];
    const one = await plan("sap_cpi_manage_package", deletion, contents(a, b));
    const two = await plan("sap_cpi_manage_package", deletion, contents(b, a));
    const three = await plan("sap_cpi_manage_package", deletion, contents(a));
    expect(one.state.untrusted).toEqual({
      Id: "acme",
      Version: "1.0.0",
      contents: [
        { kind: "IntegrationDesigntimeArtifacts", id: "invoices", version: "1.0.2" },
        { kind: "IntegrationDesigntimeArtifacts", id: "orders", version: "1.0.1" },
        { kind: "ScriptCollectionDesigntimeArtifacts", id: "tools", version: "1.0.0" },
      ],
    });
    expect(two.digest).toBe(one.digest);
    expect(half(three, STATE)).not.toBe(half(one, STATE));
  });

  it("says when a package has more than was read", async () => {
    const many = () => Response.json({ d: { results: [{ Id: "a" }], __next: "https://x.test/?$skiptoken=1" } });
    const answers = { ...contents(), [`${PACKAGE}/IntegrationDesigntimeArtifacts`]: many };
    expect((await plan("sap_cpi_manage_package", deletion, answers)).state["reason"]).toContain("more artifacts");
  });

  it("covers both queues of a move, and counts their messages", async () => {
    const queue = (name: string, count: number) => () =>
      entity({ Name: name, numberOfMessages: `${count}`, active: "1" });
    const move = { action: "move_messages", sourceQueue: "in", targetQueue: "aside", allMessages: true };
    for (const [tool, args] of [
      ["sap_cpi_manage_messaging_queues", move],
      ["sap_eic_manage_messaging_queues", { ...move, allMessages: undefined, messageIds: ["1"] }],
    ] as const) {
      const both = { "/MessagingQueues('in')": queue("in", 7), "/MessagingQueues('aside')": queue("aside", 2) };
      const found = await plan(tool, args, both);
      expect(found.state).toEqual({
        checked: true,
        exists: true,
        untrusted: { source_queue: { Name: "in" }, target_queue: { Name: "aside" } },
      });
      expect(found.impact).toEqual({ messages: 7, target_messages: 2 });
      const without = await plan(tool, args, { ...both, "/MessagingQueues('aside')": nothing });
      expect(without.state).toMatchObject({ exists: false, untrusted: { target_queue: null } });
    }
  });

  it("asks a list where SAP offers no read of one", async () => {
    const topic = { action: "unsubscribe", queueName: "orders", topicPattern: "acme/*" };
    const topics = (...patterns: string[]) => ({
      "/queues/orders/subscriptions": () => Response.json(patterns.map((topicPattern) => ({ topicPattern }))),
    });
    const there = await plan("sap_em_manage_queue_subscription", topic, topics("other/*", "acme/*"));
    expect(there.state).toEqual({ checked: true, exists: true });
    const gone = await plan("sap_em_manage_queue_subscription", topic, topics("other/*"));
    expect(gone.state).toEqual({ checked: true, exists: false });

    await start({ SAP_EIC_URL: "https://eic.example.test/location/edge01" });
    const partner = { action: "delete_partner", pid: "acme (1)" };
    const partners = (...pids: string[]) => ({ "/api/v1/Partners": () => list(...pids.map((Pid) => ({ Pid }))) });
    expect((await plan("sap_eic_manage_partner_directory", partner, partners("acme (1)"))).state["exists"]).toBe(true);
    expect((await plan("sap_eic_manage_partner_directory", partner, partners("globex"))).state["exists"]).toBe(false);
  });

  it("isn't checked when the list is longer than what was read and doesn't show it", async () => {
    const endless = () => Response.json({ d: { results: [{ Pid: "x" }], __next: "https://x.test/?$skiptoken=1" } });
    await start({ SAP_EIC_URL: "https://eic.example.test/location/edge01" });
    const partner = { action: "delete_partner", pid: "acme" };
    const found = await plan("sap_eic_manage_partner_directory", partner, { "/Partners": endless });
    expect(found.state).toEqual({ checked: false, reason: expect.stringContaining("more partners") as string });
    const topic = { action: "subscribe", queueName: "orders", topicPattern: "acme/*" };
    const topics = await plan("sap_em_manage_queue_subscription", topic, { "/subscriptions": endless });
    expect(topics.state).toEqual({ checked: false, reason: expect.stringContaining("more topics") as string });
  });
});

describe("who can plan", () => {
  const args = { action: "delete", packageId: "acme" };

  it("a read-only deployment and a caller who may only read, and neither can make the change", async () => {
    const caller = { token: "t", clientId: "agent", scopes: ["sap.read"] };
    const scoped = { serverOptions: { enforceScopes: true, grantedScopes: caller.scopes }, authInfo: caller };
    for (const setUp of [() => start({ MCP_TOOL_PROFILE: "read-only" }), () => start({}, scoped)]) {
      await setUp();
      const found = await plan("sap_cpi_manage_package", args, { "('acme')": nothing });
      expect(found.access).toBe("destructive");
      h!.recorder.calls.splice(0);
      const change = await h!.client
        .callTool({ name: "sap_cpi_manage_package", arguments: args })
        .catch(() => undefined);
      expect(change?.isError ?? true).toBe(true);
      expect(requests()).toEqual([]);
    }
  });

  it("only changes on the list of allowed tools, also where the profile offers none of them", async () => {
    const MCP_ALLOWED_TOOLS = "sap_plan_change,sap_cpi_manage_package:delete,sap_apim_manage_proxy:get";
    await start({ MCP_ALLOWED_TOOLS, MCP_TOOL_PROFILE: "read-only" });
    const { tools } = await h!.client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(["sap_apim_manage_proxy", "sap_plan_change"]);
    const planner = tools.find(({ name }) => name === "sap_plan_change");
    expect(planner?.inputSchema.properties?.["tool"]).toMatchObject({ enum: ["sap_cpi_manage_package"] });
    await plan("sap_cpi_manage_package", args, { "('acme')": nothing });
    expect(await refusal("sap_cpi_manage_package", { ...args, action: "create" })).toContain("[FORBIDDEN_BY_PROFILE]");
    expect(requests()).toEqual([]);
  });

  it("nobody, where the list leaves nothing to change", async () => {
    await start({ MCP_ALLOWED_TOOLS: "sap_plan_change,sap_cpi_manage_package:get" });
    expect((await h!.client.listTools()).tools.map(({ name }) => name)).toEqual(["sap_cpi_manage_package"]);
  });

  it("only with payload access a change that returns a payload", async () => {
    await start({ MCP_ALLOW_PAYLOAD_ACCESS: "false" });
    const planner = (await h!.client.listTools()).tools.find(({ name }) => name === "sap_plan_change");
    const names = (planner?.inputSchema.properties?.["tool"] as { enum: string[] }).enum;
    expect(names).not.toContain("sap_em_consume_message");
    expect(names).toContain("sap_em_acknowledge_message");
  });
});

describe("the declarations", () => {
  it("say for every change of every tool how to read its state, and for nothing else", async () => {
    let changes = 0;
    for (const definition of await allTools()) {
      const { name, access } = definition;
      const values = "field" in access ? Object.keys(access.actions) : [undefined];
      for (const action of values) {
        const args = { action };
        const reads = classifyAccess(access, args) === "read";
        expect(stateReaderOf(definition, args) === undefined, `${name} ${action ?? ""}`).toBe(reads);
        if (!reads) changes++;
      }
    }
    expect(changes).toBeGreaterThan(80);
  });
});
