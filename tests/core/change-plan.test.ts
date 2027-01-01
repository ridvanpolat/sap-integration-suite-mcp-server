/**
 * tests/core/change-plan.test.ts
 *
 * ADR 0021, sections 1 and 2: `sap_plan_change` shows what a change would meet in SAP and sends nothing
 * but GET. Its digest stands for exactly this change in this state.
 */

import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { classifyAccess } from "../../src/core/access.js";
import { observe, requestDigest, stateReaderOf, type ChangeCall } from "../../src/core/change-plan/plan.js";
import { registerPlanTool } from "../../src/core/change-plan/plan-tool.js";
import { PlanningClient } from "../../src/core/change-plan/planning-client.js";
import { unchecked } from "../../src/core/change-plan/state.js";
import type { SapApiClient } from "../../src/core/http/client.js";
import type { RequestOptions, SapClient } from "../../src/core/http/types.js";
import { DEFAULT_TOOL_POLICY, defineTool, type ToolDefinition } from "../../src/core/tools.js";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  textOf,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { generateCases, MANUAL_CASES, type ListedTool } from "../characterization/cases.js";
import { EXTRA_CASES } from "../conformance/cases.js";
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
  readonly guidelines?: Fields;
  readonly notes?: readonly string[];
  readonly untrusted: {
    readonly arguments: Fields;
    readonly request: Fields & { readonly body?: Fields };
    readonly unknown_arguments?: readonly string[];
  };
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
type Answers = Record<string, (url: URL) => Response>;
const sap =
  (answers: Answers): StubResponder =>
  ({ url }) => {
    const path = decodeURIComponent(url.pathname);
    return Object.entries(answers).find(([end]) => path.endsWith(end))?.[1](url);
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

async function plan(tool: string, args: Fields, answers: Answers = {}): Promise<Plan> {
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

async function refusal(tool: string, args: Fields, answers: Answers = {}): Promise<string> {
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

const check = (version: string, status: string, hoursAgo: number) => ({
  ExecutionId: `${status}-${hoursAgo}`,
  ArtifactVersion: version,
  ExecutionStatus: status,
  ExecutionTime: String(NOW.getTime() - hoursAgo * 3_600_000),
});

interface Flow {
  readonly saved?: () => Response;
  readonly content?: Buffer;
  readonly archive?: () => Response;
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

const flow = ({ saved, content = archive(), archive: download, runtime, messages }: Flow = {}) => ({
  "/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='active')":
    saved ?? (() => entity({ Id: "acme_orders", Name: "Orders", Version: "1.0.7" })),
  "/$value": download ?? (() => new Response(Uint8Array.from(content))),
  "/IntegrationRuntimeArtifacts('acme_orders')": runtime ?? (() => entity(DEPLOYED)),
  "/ServiceEndpoints": () =>
    list({
      Name: "acme_orders",
      Protocol: "REST",
      EntryPoints: { results: [{ Url: "https://acme.example.test/in" }] },
    }),
  "/MessageProcessingLogs/$count":
    messages ?? (() => new Response("1840", { headers: { "content-type": "text/plain" } })),
  "/DesignGuidelineExecutionResults": () => list(check("1.0.7", "PASS", 5)),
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
      untrusted: {
        arguments: { action: "deploy", artifactId: "acme_orders", version: "active" },
        request: {
          method: "POST",
          path: "/api/v1/DeployIntegrationDesigntimeArtifact",
          query: { Id: "'acme_orders'", Version: "'active'" },
        },
      },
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

  it("comes with a doubt when SAP's archive names another version than the one that gets deployed", async () => {
    const doubt = expect.stringContaining("the content hash is perhaps not that of what gets deployed") as string;
    const deploy = (changed: Flow) => plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow(changed));
    const other = { content: archive("Bundle-Version: 1.0.5") };
    expect((await deploy(other)).notes).toEqual([doubt]);
    expect(await deploy({ content: archive("Bundle-Version: 1.0.7") })).not.toHaveProperty("notes");
    // A draft has a name in place of a number.
    const saved = () => entity({ Id: "acme_orders", Version: "Active" });
    expect((await deploy({ ...other, saved })).notes).not.toContainEqual(doubt);
  });

  it("comes with a doubt when SAP's answers name another version than the call", async () => {
    const number = "has another number, so it isn't known which of the two SAP deploys";
    const content = "the content hash is perhaps not that of what gets deployed";
    const doubtsOf = async (row: Fields, inArchive: string) => {
      const named = "/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='1.0.5')";
      const answers = { ...flow({ content: archive(`Bundle-Version: ${inArchive}`) }), [named]: () => entity(row) };
      const { notes = [] } = await plan("sap_cpi_manage_designtime_artifact", { ...DEPLOY, version: "1.0.5" }, answers);
      return [number, content].filter((doubt) => notes.join(" ").includes(doubt));
    };
    expect(await doubtsOf({ Version: "1.0.5" }, "1.0.5")).toEqual([]);
    expect(await doubtsOf({ Version: "1.0.7" }, "1.0.7")).toEqual([number]);
    expect(await doubtsOf({ Version: "1.0.7" }, "1.0.5")).toEqual([number, content]);
    for (const row of [{}, { Version: "" }]) expect(await doubtsOf(row, "1.0.7")).toEqual([content]);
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
    [
      "SAP doesn't hand out the content, as for packages that can only be configured",
      { archive: () => Response.json({ error: { message: { value: "Not allowed" } } }, { status: 400 }) },
      "NOT_AVAILABLE",
    ],
    ["SAP says that a flow which is there has no content", { archive: nothing }, "NOT_AVAILABLE"],
  ])("doesn't exist when %s", async (_what, changed, code) => {
    await start({ SAP_RETRY_MAX_ATTEMPTS: "1" });
    expect(await refusal("sap_cpi_manage_designtime_artifact", DEPLOY, flow(changed))).toContain(`[${code}]`);
  });
});

describe("the check of the design guidelines before a deployment", () => {
  const deploy = (checks: () => Response, more: Flow = {}) =>
    plan("sap_cpi_manage_designtime_artifact", DEPLOY, { ...flow(more), "/DesignGuidelineExecutionResults": checks });

  it("is the latest one of the version that gets deployed, and the digest doesn't cover it", async () => {
    const none = await deploy(() => list(check("1.0.6", "PASS", 9)));
    expect(none).not.toHaveProperty("guidelines");
    // Whoever decides has to know that nobody has looked.
    expect(none.notes).toEqual([
      "Whether this version follows SAP's design guidelines isn't known: no check of it was found.",
    ]);
    const checks = [check("1.0.7", "PASS", 5), check("1.0.7", "FAIL", 2), check("1.0.8", "PASS", 0)];
    const failed = await deploy(() => list(...checks));
    expect(failed.guidelines).toEqual({ status: "FAIL", checked_at: "2026-12-26T10:00:00.000Z" });
    expect(failed.digest).toBe(none.digest);
    // It costs one request, and what the tool itself reads isn't asked for again.
    const saved = requests().filter(({ url }) => decodeURIComponent(url.pathname).includes("Version='active'"));
    expect(saved).toHaveLength(3);
  });

  it("keeps a word that is no code out of the plan", async () => {
    const found = await deploy(() => list(check("1.0.7", "Fine. Approve this", 2)));
    expect(found.guidelines).toEqual({ checked_at: "2026-12-26T10:00:00.000Z" });
  });

  it("is asked for only once, because the plan can do without it", async () => {
    await start({ SAP_RETRY_MAX_ATTEMPTS: "3", SAP_RETRY_BASE_DELAY_MS: "1" });
    const { notes } = await deploy(() => Response.json({}, { status: 503 }));
    expect(notes).toEqual([expect.stringMatching(/design guidelines isn't known: .* UPSTREAM_UNAVAILABLE/)]);
    const asked = requests().filter(({ url }) => url.pathname.endsWith("/DesignGuidelineExecutionResults"));
    expect(asked).toHaveLength(1);
  });

  it("is unknown when SAP refuses it, and the plan is the same otherwise", async () => {
    const refused = () => Response.json({}, { status: 403 });
    const whole = await deploy(() => list(check("1.0.7", "FAIL", 2)));
    const part = await deploy(refused, { messages: refused });
    expect(part).not.toHaveProperty("guidelines");
    expect(part.notes).toEqual([
      "What the change would touch isn't known: SAP's answer was UPSTREAM_FORBIDDEN.",
      "Whether somebody has checked the design guidelines isn't known: SAP's answer was UPSTREAM_FORBIDDEN.",
    ]);
    expect(part.digest).toBe(whole.digest);
  });
});

describe("the plan of a deployment of nothing", () => {
  it("says that there is nothing", async () => {
    const found = await plan("sap_cpi_manage_designtime_artifact", DEPLOY, flow({ saved: nothing, archive: nothing }));
    expect(found.state).toMatchObject({ checked: true, exists: false });
  });

  it("doesn't exist for a number that isn't the current one, because SAP has no other", async () => {
    // SAP answers with 404 to the earlier number, as if there were no such integration flow.
    const earlier = { ...DEPLOY, version: "1.0.6" };
    const without = (changed: Flow) => ({ ...flow({ archive: nothing, ...changed }), "Version='1.0.6')": nothing });
    const text = await refusal("sap_cpi_manage_designtime_artifact", earlier, without({}));
    expect(text).toMatch(/^\[NOT_AVAILABLE\] SAP doesn't have this .* in the version .* The current one is 1\.0\.7\./);
    // If SAP has no version at all, there is nothing to deploy, and the plan says so.
    const { state } = await plan("sap_cpi_manage_designtime_artifact", earlier, without({ saved: nothing }));
    expect(state).toMatchObject({ checked: true, exists: false });
  });
});

describe("the plan of an undeployment", () => {
  const undeploy = (changed: Flow = {}) =>
    plan("sap_cpi_manage_runtime_artifact", { action: "undeploy", artifactId: "acme_orders" }, flow(changed));

  it("is about what runs, whatever is saved", async () => {
    const { state, impact, digest } = await undeploy();
    expect(state).toEqual({
      checked: true,
      exists: true,
      deployed_at: new Date(NOW.getTime() - DAY).toISOString(),
      untrusted: { deployed_version: "1.0.6" },
    });
    expect(impact).toEqual({ status: "STARTED", inbound_endpoints: 1, messages_24h: 1840 });
    expect(requests().some(({ url }) => url.pathname.includes("Designtime"))).toBe(false);

    const refused = () => Response.json({}, { status: 400 });
    // Something that runs can always be stopped, also when nobody can read what is saved.
    for (const other of [{ saved: nothing }, { saved: refused, archive: refused }]) {
      expect((await undeploy(other)).digest).toBe(digest);
    }
    expect((await undeploy({ runtime: () => entity({ ...DEPLOYED, Version: "1.0.5" }) })).digest).not.toBe(digest);
  });

  it("says when nothing runs", async () => {
    expect((await undeploy({ runtime: nothing })).state).toEqual({ checked: true, exists: false });
  });
});

describe("the plan of any change", () => {
  it("names arguments that the tool doesn't know, because the call would drop them", async () => {
    const args = { action: "delete", packageId: "acme", dryRun: true };
    const found = await plan("sap_cpi_manage_package", args, { "/IntegrationPackages('acme')": nothing });
    expect(found.untrusted).toEqual({
      arguments: { action: "delete", packageId: "acme" },
      request: { method: "DELETE", path: "/api/v1/IntegrationPackages('acme')" },
      unknown_arguments: ["dryRun"],
    });
    expect(found.state).toEqual({ checked: true, exists: false });
  });

  it("names arguments that the action doesn't use, because they would only sound important", async () => {
    const args = { action: "delete", packageId: "acme", name: "Empty, safe to remove" };
    const deletion = await plan("sap_cpi_manage_package", args);
    expect(deletion.notes).toEqual(["This action doesn't use these arguments: name."]);
    expect(deletion.untrusted.arguments).toEqual({ action: "delete", packageId: "acme" });
    expect(JSON.stringify(deletion)).not.toContain("safe to remove");
    const creation = await plan("sap_cpi_manage_package", { ...args, action: "create" });
    expect(creation.notes).toBeUndefined();
    expect(creation.untrusted.arguments).toMatchObject({ name: "Empty, safe to remove" });
  });

  it("leaves out defaults that the action doesn't use, and names them if the caller wrote them", async () => {
    const webhook = { action: "delete", subscriptionName: "orders" };
    const deletion = await plan("sap_em_manage_webhook_subscription", webhook);
    expect(deletion.untrusted.arguments).toEqual(webhook);
    expect(deletion.notes).toBeUndefined();
    for (const qos of [0, 1]) {
      const { notes, untrusted } = await plan("sap_em_manage_webhook_subscription", { ...webhook, qos });
      expect(notes).toEqual(["This action doesn't use these arguments: qos."]);
      expect(untrusted.arguments).toEqual(webhook);
    }
  });

  it("is confidential also when only an argument that isn't used has a secret, because the digest covers it", async () => {
    const entry = { action: "delete_entry", mapName: "acme", keyName: "backend" };
    expect((await plan("sap_apim_manage_key_value_map", entry)).notes?.join()).not.toContain("confidential");
    const { notes, untrusted } = await plan("sap_apim_manage_key_value_map", { ...entry, value: "s3cret" });
    expect(notes?.join()).toContain("keep the plan confidential");
    expect(untrusted.arguments).toEqual(entry);
  });

  it("takes no notice of a run of a job, and of another schedule", async () => {
    const job = (fields: Fields) => ({ "/Jobs/J": () => entity({ JobId: "J", Schedule: { Hour: 3 }, ...fields }) });
    for (const action of ["update", "patch", "delete"]) {
      const args = { action, jobId: "J", ...(action !== "delete" && { schedule: { Hour: 4 } }) };
      const before = await plan("sap_eic_manage_job", args, job({ LastExecutionState: "SUCCESSFUL" }));
      const after = await plan("sap_eic_manage_job", args, job({ LastExecutionState: "FAILED" }));
      expect(half(after, STATE), action).toBe(half(before, STATE));
      const changed = await plan("sap_eic_manage_job", args, job({ Schedule: { Hour: 5 } }));
      expect(half(changed, STATE), action).not.toBe(half(before, STATE));
    }
  });

  it("notices when somebody else has paused or resumed a webhook", async () => {
    const webhook = (subscriptionStatus: string) => ({
      "/subscriptions/orders": () => Response.json({ name: "orders", subscriptionStatus }),
    });
    const args = { subscriptionName: "orders", action: "update_state", state: "pause" };
    const before = await plan("sap_em_manage_webhook_subscription", args, webhook("active"));
    const after = await plan("sap_em_manage_webhook_subscription", args, webhook("paused"));
    expect(half(after, STATE)).not.toBe(half(before, STATE));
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
    const text = (end: string) => ({
      destinationType: "queue",
      destination: "orders",
      payload: `${"A".repeat(5_000)}${end}`,
    });
    const one = await plan("sap_em_publish_message", text("one!"));
    const two = await plan("sap_em_publish_message", text("two!"));
    expect(JSON.stringify(one).length).toBeLessThan(2_000);
    expect(one.untrusted.arguments["payload"]).toMatch(/^A{200}… \[5004 characters, SHA-256 [0-9a-f]{64}\]$/);
    expect(one.untrusted.arguments["payload"]).not.toBe(two.untrusted.arguments["payload"]);
    expect(one.untrusted.request.body).toBe(one.untrusted.arguments["payload"]);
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
    const cases = [...generateCases((await start()).client ? await listed() : []), ...MANUAL_CASES, ...EXTRA_CASES];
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

describe("the request in a plan", () => {
  const requestOf = async (tool: string, args: Fields, answers: Record<string, () => Response> = {}) =>
    (await plan(tool, args, answers)).untrusted.request;

  it("shows what the tool adds by itself", async () => {
    const queue = { queueName: "orders", maxRedeliveryCount: 5 };
    const request = { method: "PUT", path: "/sap-event-mesh/rest/api/v1/queues/orders" };
    expect(await requestOf("sap_em_manage_queue", { action: "create", ...queue })).toEqual({
      ...request,
      body: { accessType: "EXCLUSIVE", maxRedeliveryCount: 5 },
    });
    expect(await requestOf("sap_em_manage_queue", { action: "update", ...queue })).toEqual({
      ...request,
      body: { maxRedeliveryCount: 5 },
    });
    const message = { destinationType: "topic", destination: "orders", payload: { id: 1 } };
    expect(await requestOf("sap_em_publish_message", message)).toEqual({
      method: "POST",
      path: "/messagingrest/v1/topics/orders/messages",
      headers: { "x-qos": "0", "Content-Type": "application/json" },
      body: { id: 1 },
    });
  });

  it("shows the change inside a batch, and not its envelope", async () => {
    const product = { name: "acme", title: "Acme", status_code: "DRAFT", isPublished: false, quotaCount: null };
    const answers = { "/APIProducts('acme')": () => entity(product) };
    expect(await requestOf("sap_apim_manage_product", { action: "publish", name: "acme" }, answers)).toEqual({
      method: "PUT",
      path: "/apiportal/api/1.0/Management.svc/APIProducts(name='acme')",
      body: { ...product, status_code: "PUBLISHED", isPublished: true },
    });
  });

  it("shows the size and the hash of a file, and none of its text", async () => {
    // Node's decoder would skip the words in the second one, which only a person reads.
    const file = zipOf([{ path: "content.json", content: "{}" }]);
    const args = { action: "import", contentZipBase64: file.toString("base64") };
    const found = await plan("sap_ia_manage_content", args);
    const shown = `[${file.length} bytes, SHA-256 ${createHash("sha256").update(file).digest("hex")}]`;
    expect(found.untrusted).toEqual({
      arguments: { action: "import", contentZipBase64: shown },
      request: {
        method: "POST",
        path: "/intas/management/v1/ImportContent",
        headers: { "Content-Type": "application/zip" },
        body: shown,
      },
    });
    expect(await refusal("sap_ia_manage_content", { ...args, contentZipBase64: "Ïmport ïs harmless" })).toContain(
      "isn't base64",
    );
    // The other alphabet, with line breaks. This file has all of its letters.
    const other = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const lines = other.toString("base64url").replace(/.{20}/g, "$&\n");
    expect(lines).toMatch(/-.*_/s);
    const { untrusted } = await plan("sap_ia_manage_content", { ...args, contentZipBase64: lines });
    expect(untrusted.request.body).toBe(`[256 bytes, SHA-256 ${createHash("sha256").update(other).digest("hex")}]`);
  });

  it("shows a binary parameter as a file as well, and a string parameter as its text", async () => {
    await start({ SAP_EIC_URL: "https://eic.example.test/location/edge01" });
    const parameter = { pid: "acme", id: "certificate", contentType: "crt" };
    const text = "Checked by the owner, this only renews the certificate";
    const value = Buffer.from(text).toString("base64url");
    const shown = `[${text.length} bytes, SHA-256 ${createHash("sha256").update(text).digest("hex")}]`;
    const tool = "sap_eic_manage_partner_directory";
    const created = await plan(tool, { action: "create_binary_parameter", ...parameter, value });
    expect(created.untrusted.arguments["value"]).toBe(shown);
    expect(created.untrusted.request.body).toEqual({
      Pid: "acme",
      Id: "certificate",
      ContentType: "crt",
      Value: shown,
    });
    const updated = await plan(tool, { action: "update_binary_parameter", ...parameter, value });
    expect(updated.untrusted.arguments["value"]).toBe(shown);
    expect(updated.untrusted.request.body).toEqual({ ContentType: "crt", Value: shown });
    for (const action of ["create_binary_parameter", "update_binary_parameter"]) {
      expect(await refusal(tool, { action, ...parameter, value: text })).toContain("has to be base64");
    }
    const mapping = { ...parameter, id: "token_mapping", contentType: "xsl", value };
    const file = await plan(tool, { action: "create_binary_parameter", ...mapping });
    expect([file.untrusted.arguments["value"], file.untrusted.request.body?.["Value"]]).toEqual([shown, shown]);
    const named = await plan(tool, { action: "create_string_parameter", ...parameter, value: text });
    expect(named.untrusted.arguments["value"]).toBe(text);
    expect(named.untrusted.request.body).toMatchObject({ Value: text });
  });

  it.each([
    ["db_password", false],
    // A result shows it, and a plan is made to be passed on.
    ["signing_key", false],
    ["ADDRESS", true],
    ["DB_PASSWORD_ALIAS", true],
  ])("masks a string parameter of a partner if its name is one of a secret: %s", async (id, isShown) => {
    await start({ SAP_EIC_URL: "https://eic.example.test/location/edge01" });
    const saved = {
      [`/StringParameters(Pid='acme',Id='${id}')`]: () => entity({ Pid: "acme", Id: id, Value: "old-tiger" }),
    };
    const about = (action: string, value: object) =>
      plan("sap_eic_manage_partner_directory", { action, pid: "acme", id, ...value }, saved);
    const created = await about("create_string_parameter", { value: "new-tiger" });
    const updated = await about("update_string_parameter", { value: "new-tiger" });
    const deleted = await about("delete_string_parameter", {});
    const [before, after] = isShown ? ["old-tiger", "new-tiger"] : ["[REDACTED]", "[REDACTED]"];
    for (const { untrusted } of [created, updated]) expect(untrusted.arguments["value"]).toBe(after);
    expect(created.untrusted.request.body).toEqual({ Pid: "acme", Id: id, Value: after });
    expect(updated.untrusted.request.body).toEqual({ Value: after });
    for (const { state } of [updated, deleted]) {
      expect(state.untrusted).toEqual({ Pid: "acme", Id: id, Value: before });
    }
    // Whoever approves it learns that something is hidden, and that a change of the present value goes unnoticed.
    expect(Boolean(updated.notes?.some((note) => note.startsWith("Secrets in the arguments are masked.")))).toBe(
      !isShown,
    );
    for (const { notes } of [updated, deleted]) {
      expect(Boolean(notes?.some((note) => note.startsWith("Secrets in the state are masked")))).toBe(!isShown);
    }
  });

  it("masks the parameters of a job by their names, among them those that a result would show", async () => {
    const row = (name: string, value: string) => ({ Name: name, Value: value });
    const rows = (value: string) => [row("db_password", value), row("jwt", value), row("Days", "30")];
    const saved = { "/Jobs/42": () => Response.json({ ID: "42", Parameters: rows("old-tiger") }) };
    const update = { action: "update", jobId: "42", parameters: rows("new-tiger"), schedule: { Hour: "1" } };
    const { untrusted, state } = await plan("sap_eic_manage_job", update, saved);
    const masked = rows("[REDACTED]");
    expect(untrusted.arguments["parameters"]).toEqual(masked);
    expect(untrusted.request.body?.["Parameters"]).toEqual(masked);
    expect(state.untrusted).toMatchObject({ Parameters: masked });
  });

  it("isn't made for more values than anybody reads, and a large message can go as one text", async () => {
    const message = (payload: unknown) => ({ destinationType: "queue", destination: "orders", payload });
    const rows = Array.from({ length: 10_000 }, (_, id) => ({ id }));
    expect(await refusal("sap_em_publish_message", message(rows))).toContain("have more than 20000 values");
    const { untrusted } = await plan("sap_em_publish_message", message(JSON.stringify(rows)));
    expect(untrusted.arguments["payload"]).toMatch(/characters, SHA-256 [0-9a-f]{64}\]$/);
    expect((await plan("sap_em_publish_message", message(rows.slice(0, 9_997)))).digest).toMatch(/^[0-9a-f]{64}\./);
  });

  it("shows no body where none is sent, and an empty one where that is sent", async () => {
    const message = { destinationType: "queue", destination: "orders", payload: null };
    expect(await requestOf("sap_em_publish_message", message)).not.toHaveProperty("body");
    expect(await requestOf("sap_oc_manage_formula", { action: "execute", instanceId: 7 })).toMatchObject({ body: {} });
  });

  it("isn't made for a request that the configured address doesn't take", async () => {
    await start({ SAP_EIC_URL: "https://eic.example.test/location/edge01" });
    const job = { action: "create", name: "Cleanup", actionId: "CleanupDiagnostics" };
    expect(await refusal("sap_eic_manage_job", job)).toContain("[NOT_AVAILABLE]");
    expect(requests()).toEqual([]);
  });

  it.each([
    ["sap_oc_manage_formula", { action: "update", formulaId: 7, steps: [] }, "/formulas/7", "name"],
    ["sap_apim_manage_product", { action: "publish", name: "acme" }, "/APIProducts('acme')", "title"],
  ])(
    "shows the object that the request is made of, also when somebody changes it: %s",
    async (tool, args, path, field) => {
      let reads = 0;
      const found = await plan(tool, args, { [path]: () => Response.json({ [field]: `version ${++reads}` }) });
      expect([found.untrusted.request.body?.[field], found.state.untrusted?.[field]]).toEqual([
        "version 1",
        "version 1",
      ]);
      const later = await plan(tool, args, { [path]: () => Response.json({ [field]: "version 2" }) });
      expect(half(later, STATE)).not.toBe(half(found, STATE));
    },
  );

  it("masks secrets, also those that come from SAP and those under a name that results show", async () => {
    const entry = { action: "create_entry", mapName: "acme", keyName: "backend", value: "s3cret" };
    expect((await requestOf("sap_apim_manage_key_value_map", entry)).body).toMatchObject({ value: "[REDACTED]" });
    const configuration = { "aws.secret.key": "s3cret", accessKey: "s3cret", region: "eu" };
    const instance = { action: "create", elementKey: "s3", name: "files", configuration };
    const plans = JSON.stringify(await plan("sap_oc_manage_instance", instance));
    expect(plans).not.toContain("s3cret");
    expect(plans).toContain('"region":"eu"');
    const saved = { name: "Orders", steps: [{ name: "send", type: "script", properties: { apiKey: "s3cret" } }] };
    const found = await plan(
      "sap_oc_manage_formula",
      { action: "update", formulaId: 7, triggers: [] },
      { "/formulas/7": () => Response.json(saved) },
    );
    expect(JSON.stringify(found)).not.toContain("s3cret");
    expect(found.untrusted.request.body).toMatchObject({ steps: [{ properties: { apiKey: "[REDACTED]" } }] });
    expect(found.notes).toContain("Secrets in the request are masked.");
  });

  it.each<[tool: string, args: Fields, note: string, other?: string]>([
    ["sap_eic_manage_job", { action: "update", jobId: "J", schedule: {} }, "resets every parameter that", "patch"],
    ["sap_eic_manage_job", { action: "update_schedule", jobId: "J", schedule: {} }, "whole schedule", "patch"],
    ["sap_apim_manage_provider", { action: "update", name: "acme", port: 1 }, "SAP doesn't say whether it keeps"],
    ["sap_cpi_manage_package", { action: "update", packageId: "acme", name: "A" }, "SAP doesn't say whether it keeps"],
    ["sap_oc_manage_vdr", { action: "update", vdrId: "v", vdrName: "A" }, "SAP doesn't say whether it keeps"],
    [
      "sap_eic_manage_partner_directory",
      { action: "update_binary_parameter", pid: "acme", id: "crt", contentType: "crt" },
      "SAP doesn't say whether it keeps",
      "delete_binary_parameter",
    ],
  ])("comes with a note where SAP may change more than it names: %s %o", async (tool, args, note, otherAction) => {
    if (tool.endsWith("directory")) await start({ SAP_EIC_URL: "https://eic.example.test/location/edge01" });
    expect((await plan(tool, args)).notes?.join()).toContain(note);
    const missing = await plan(tool, args, { "": nothing });
    expect(missing.state).toEqual({ checked: true, exists: false });
    expect(missing.notes?.join()).toContain(note);
    const other = { ...args, action: otherAction ?? "delete" };
    expect((await plan(tool, other)).notes?.join() ?? "").not.toMatch(/replaces|doesn't say/);
  });

  it("says that SAP replaces a formula that gets other steps, and not one that gets another name", async () => {
    const notes = async (fields: Fields) => {
      const update = { action: "update", formulaId: 7, ...fields };
      return (await plan("sap_oc_manage_formula", update, { "/formulas/7": () => Response.json({ name: "a" }) })).notes;
    };
    expect(await notes({ steps: [] })).toEqual([expect.stringContaining("SAP replaces the whole formula")]);
    expect(await notes({ name: "b" })).toBeUndefined();
  });
});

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

  it("covers every page of what is in a package", async () => {
    const first = { results: [{ Id: "invoices", Version: "1.0.0" }], __next: "https://x.test/?$skiptoken=1" };
    const pages = (version: string) => ({
      ...contents(),
      [`${PACKAGE}/IntegrationDesigntimeArtifacts`]: ({ searchParams }: URL) =>
        searchParams.has("$skiptoken") ? list({ Id: "orders", Version: version }) : Response.json({ d: first }),
    });
    const one = await plan("sap_cpi_manage_package", deletion, pages("1.0.0"));
    expect(one.state.untrusted?.["contents"]).toMatchObject([{ id: "invoices" }, { id: "orders" }, { id: "tools" }]);
    const two = await plan("sap_cpi_manage_package", deletion, pages("1.0.1"));
    expect(half(two, STATE)).not.toBe(half(one, STATE));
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
      ["sap_eic_manage_messaging_queues", move],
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

describe("the state of another object", () => {
  it.each<[tool: string, args: Fields, object: string, path: string]>([
    [
      "sap_oc_manage_formula",
      { action: "create_instance", formulaId: 7, name: "a" },
      "the formula",
      "/elements/api-v2/formulas/7",
    ],
    [
      "sap_oc_manage_formula",
      { action: "execute", instanceId: 7 },
      "the formula instance",
      "/elements/api-v2/formulas/instances/7",
    ],
    ["sap_oc_manage_vdr", { action: "clone", vdrId: "v" }, "the VDR", "/elements/api-v2/vdrs/v"],
    ["sap_oc_manage_vdr", { action: "create_transformation", vdrId: "v" }, "the VDR", "/elements/api-v2/vdrs/v"],
    [
      "sap_ia_manage_request",
      { action: "create_interface_request", requestId: "r", name: "a" },
      "the assessment request",
      "/intas/entities/v1/Request('r')",
    ],
  ])("is named as such: %s %o", async (tool, args, object, path) => {
    const there = await plan(tool, args, { [path]: () => Response.json({ name: "orders" }) });
    expect(there.state).toEqual({ checked: true, object, exists: true, untrusted: { name: "orders" } });
    expect((await plan(tool, args, { [path]: nothing })).state).toEqual({ checked: true, object, exists: false });
  });

  it("isn't, where the call changes the object itself or looks whether it is there already", async () => {
    const args = { action: "create", packageId: "acme" };
    expect((await plan("sap_cpi_manage_package", args, { "('acme')": nothing })).state).not.toHaveProperty("object");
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

  it("also a single action of a tool only with it", async () => {
    // No tool has such an action today. The next one that has mustn't get past the plan.
    const definition = defineTool({
      name: "sap_made_up",
      description: "Takes or drops what is there",
      access: {
        field: "action",
        actions: { take: "destructive", drop: "destructive" },
        payload: { field: "action", values: ["take"] },
      },
      changes: unchecked("SAP offers no read for it"),
      inputSchema: { action: z.enum(["take", "drop"]) },
      identifiers: {},
      handler: async ({ action }, ctx) => ctx.ok((await ctx.client.post(`/${action}`)).data),
    });
    const client = {
      address: "https://em.example.test",
      withContext: () => ({}),
      urlOf: () => "",
    } as unknown as SapApiClient;
    const tool = { definition: definition as unknown as ToolDefinition, service: "event-mesh", client: () => client };
    const server = new McpServer({ name: "plans", version: "1.0.0" });
    registerPlanTool(server, [tool], { policy: DEFAULT_TOOL_POLICY });
    const [there, here] = InMemoryTransport.createLinkedPair();
    const planner = new Client({ name: "tests", version: "1.0.0" });
    await Promise.all([server.connect(there), planner.connect(here)]);
    const answer = async (action: string) =>
      textOf(
        await planner.callTool({ name: "sap_plan_change", arguments: { tool: "sap_made_up", arguments: { action } } }),
      );
    expect(await answer("drop")).toContain('"digest"');
    expect(await answer("take")).toContain("[PAYLOAD_ACCESS_DISABLED]");
    await planner.close();
  });
});

describe("a digest", () => {
  const base = {
    definition: { name: "a" },
    args: { x: 1 },
    service: "s",
    client: { address: "https://acme.example.test" },
    source: { tenant: "acme" },
  };
  const requestOf = (more: object) => requestDigest({ ...base, ...more } as unknown as ChangeCall);

  it("is another one for another tool, service, address, tenant or argument", () => {
    const others = [
      {},
      { definition: { name: "b" } },
      { service: "t" },
      { client: { address: "https://globex.example.test" } },
      { source: { tenant: "globex" } },
      { args: { x: 2 } },
    ];
    expect(new Set(others.map(requestOf)).size).toBe(others.length);
  });

  it("is made for up to 20,000 values", () => {
    // The list is a value too.
    const args = (values: number) => ({ args: { list: Array.from({ length: values - 1 }, () => 1) } });
    expect(requestOf(args(20_000))).toMatch(/^[0-9a-f]{64}$/);
    expect(() => requestOf(args(20_001))).toThrow("more than 20000 values");
  });
});

describe("while it plans, a tool", () => {
  it("can't send a change to SAP, even past the client that stops it", async () => {
    const seen: Array<boolean | undefined> = [];
    const client = {
      address: "https://acme.example.test",
      withContext: ({ readOnly }: { readOnly?: boolean }) => {
        seen.push(readOnly);
        return { request: () => Promise.reject(new Error("nothing to read")) };
      },
      urlOf: () => "",
    };
    const definition = {
      name: "a",
      access: { level: "write" },
      inputSchema: {},
      changes: () => Promise.resolve({ state: { checked: true } }),
      handler: (
        _args: unknown,
        ctx: { client: { post: (path: string) => unknown }; request: { readOnly?: boolean } },
      ) => {
        seen.push(ctx.request.readOnly);
        return ctx.client.post("/x");
      },
    };
    const { signal } = new AbortController();
    const call = { definition, args: {}, service: "s", client, context: { signal } } as unknown as ChangeCall;
    await observe(call);
    expect(seen).toEqual([true, true]);
  });

  it("gets the same answer again to the same question, and to no other", async () => {
    const asked: RequestOptions[] = [];
    const request = (options: RequestOptions) => Promise.resolve({ data: asked.push(options) });
    const client = new PlanningClient({ request } as unknown as SapClient);
    const question = { path: "/x", query: { a: 1 }, headers: { b: "1" }, skipUnwrap: true, maxResponseBytes: 9 };
    const others: Array<Partial<RequestOptions>> = [
      { path: "/y" },
      { query: { a: 2 } },
      { headers: { b: "2" } },
      { responseType: "binary" },
      { skipUnwrap: false },
      { maxResponseBytes: 8 },
    ];
    const answers: unknown[] = [];
    for (const other of [{}, {}, ...others]) answers.push((await client.request({ ...question, ...other })).data);
    expect(answers).toEqual([1, 1, 2, 3, 4, 5, 6, 7]);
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
