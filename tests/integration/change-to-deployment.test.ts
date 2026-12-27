/**
 * tests/integration/change-to-deployment.test.ts
 *
 * The way of a change through the tools that read, change, check and deploy an integration flow (docs/adr/0022 to
 * 0024). One content hash links them: what the caller has read, what each change leaves, what gets deployed, and what
 * the audit records say. An agent makes the calls, and a person accepts every question.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StubResponder } from "../characterization/harness.js";
import { connectAudited, type Audited } from "../support/audit-records.js";
import { flowWith, SapArtifacts, type StoredArtifact } from "../support/sap-artifacts.js";
import { sapError } from "../support/sap-message-log.js";
import { zipOf } from "../support/zip.js";

const READ = "sap_cpi_read_artifact_content";
const CHANGE = "sap_cpi_change_artifact_content";
const CHECK = "sap_cpi_check_artifact";
const DESIGN = "sap_cpi_manage_designtime_artifact";

const SCRIPT = "src/main/resources/script/enrich.groovy";
const SCHEMA = "src/main/resources/xsd/order.xsd";
const PARAMETERS = "src/main/resources/parameters.prop";
const MANIFEST = "META-INF/MANIFEST.MF";
const TASK = "abcd-1c3d-4v5w-x12y-ab123ghij567";
const FLOW = { artifactType: "integration_flow", artifactId: "acme_orders" };

interface Facts {
  readonly summary?: { readonly content_hash: string };
  readonly items?: ReadonlyArray<{ readonly change?: string; readonly untrusted: { readonly path: string } }>;
  readonly item?: Readonly<Record<string, unknown>> & { readonly untrusted: Readonly<Record<string, string>> };
}

/** A tenant where version 1.0.7 of the flow runs, and which checks and deploys what is saved. */
function tenant() {
  const saved = flowWith({ [SCRIPT]: "def a = 1\nreturn a\n" }, { parameters: { Receiver: "acme" } });
  const sap = new SapArtifacts({ "Integration acme_orders": saved });
  const released = Object.entries(saved.files).map(([path, content]) => ({ path, content }));
  let runs = saved.version;
  const checked: string[] = [];
  const other: StubResponder = ({ url }) => {
    const path = decodeURIComponent(url.pathname).replace("/api/v1/", "");
    if (path === "IntegrationDesigntimeArtifacts(Id='acme_orders',Version='1.0.7')/$value") {
      return new Response(Uint8Array.from(zipOf(released)));
    }
    if (path === "ExecuteIntegrationDesigntimeArtifactsGuidelines") {
      checked.push(saved.version);
      return new Response("Success");
    }
    if (path.endsWith("/DesignGuidelineExecutionResults")) {
      const results = checked.map((version, index) => ({
        ExecutionId: `check-${index + 1}`,
        ArtifactVersion: version,
        ExecutionStatus: "FAIL",
        ExecutionTime: String(Date.UTC(2026, 11, 20, 8, index)),
      }));
      return Response.json({ d: { results } });
    }
    if (path === "DeployIntegrationDesigntimeArtifact") {
      runs = saved.version;
      return new Response(TASK, { status: 202 });
    }
    if (path.startsWith("BuildAndDeployStatus")) return Response.json({ d: { TaskId: TASK, Status: "SUCCESS" } });
    if (path === "IntegrationRuntimeArtifacts('acme_orders')") {
      return Response.json({ d: { Id: "acme_orders", Version: runs, Status: "STARTED" } });
    }
    return path.startsWith("IntegrationDesigntimeArtifact") ? undefined : sapError(404, "Not found");
  };
  sap.options = { before: other };
  return sap;
}

/** Everything that a change needs, and somebody who is asked about it. */
const env = {
  MCP_ALLOW_CONTENT_READS: "true",
  MCP_ALLOW_CONTENT_WRITES: "true",
  MCP_WRITE_PACKAGES: "acme",
  MCP_LANDSCAPE: "dev",
  MCP_APPROVAL: "confirm",
  MCP_STATE_KEY: "k".repeat(32),
};

let s: Audited;
afterEach(() => s.close());

async function call(tool: string, args: Record<string, unknown>) {
  const { isError = false, content, structuredContent } = await s.call(tool, args);
  return { isError, text: content.map((part) => part.text ?? "").join("\n"), facts: structuredContent as Facts };
}

async function done(tool: string, args: Record<string, unknown>): Promise<Facts> {
  const { isError, text, facts } = await call(tool, args);
  expect(isError, text).toBe(false);
  return facts;
}

const listed = ({ items = [] }: Facts) => items.map(({ change, untrusted }) => `${change} ${untrusted.path}`);

describe("a change of an integration flow", () => {
  it("has one hash from the first look to the deployment, in the results and in the records", async () => {
    const questions: string[] = [];
    s = await connectAudited({
      env,
      onQuestion: (question) => {
        questions.push(question);
        return { action: "accept", content: {} };
      },
    });
    s.recorder.respondWith(tenant().respond);

    const read = await done(READ, { ...FLOW, action: "read", path: SCRIPT });
    const first = read.summary?.content_hash;
    const described = await done("sap_cpi_describe_integration_flow", { integrationFlowId: "acme_orders" });
    expect(described.item?.["content_hash"]).toBe(first);

    // Every change takes the hash that the one before it has returned.
    const hashes = [first];
    for (const change of [
      { action: "replace_resource", path: SCRIPT, content: `// checked\n${read.item?.untrusted["text"]}` },
      { action: "add_resource", fileName: "order.xsd", content: "<schema/>\n" },
      { action: "set_parameter", parameter: "Receiver", value: "acme-test" },
      { action: "save_version", newVersion: "1.0.8" },
    ]) {
      const { item } = await done(CHANGE, { ...FLOW, ...change, expectedContentHash: hashes.at(-1) });
      expect(item?.["previous_content_hash"]).toBe(hashes.at(-1));
      hashes.push(item?.["content_hash"] as string);
    }
    expect(new Set(hashes).size).toBe(5);
    expect(questions).toHaveLength(4);
    // Whoever has only the first hash has to look again, and nobody is asked.
    const late = await call(CHANGE, { ...FLOW, action: "delete_resource", path: SCRIPT, expectedContentHash: first });
    expect(late).toMatchObject({ isError: true, text: expect.stringContaining("[CONTENT_CHANGED]") as string });
    expect(questions).toHaveLength(4);

    expect((await done(CHECK, { ...FLOW, action: "check_guidelines" })).item).toMatchObject({ outcome: "started" });

    const compared = listed(await done(READ, { ...FLOW, action: "compare", otherVersion: "1.0.7" }));
    expect(compared).toEqual([`changed ${MANIFEST}`, `added ${PARAMETERS}`, `changed ${SCRIPT}`, `added ${SCHEMA}`]);
    // So does the deployment. With the hash from before the last change, nobody is asked and nothing is deployed.
    const deploy = { action: "deploy", artifactId: "acme_orders" };
    const early = await call(DESIGN, { ...deploy, expectedContentHash: hashes.at(-2) });
    expect(early).toMatchObject({ isError: true, text: expect.stringContaining("[CONTENT_CHANGED]") as string });
    expect(questions).toHaveLength(4);
    const { item: deployment } = await done(DESIGN, { ...deploy, expectedContentHash: hashes.at(-1) });
    expect(deployment).toMatchObject({
      task_id: TASK,
      content_hash: hashes.at(-1),
      guidelines: { status: "FAIL", checked_at: "2026-12-20T08:00:00.000Z" },
      untrusted: { artifact_id: "acme_orders", version: "1.0.8" },
    });
    const status = await done(DESIGN, { action: "deploy_status", taskId: deployment?.["task_id"] });
    expect(status.item).toMatchObject({ task_id: TASK, status: "SUCCESS" });

    // Who accepts the deployment sees the same files that differ, and the check.
    expect(questions).toHaveLength(5);
    for (const entry of compared) expect(questions[4]).toContain(entry.slice(entry.indexOf(" ") + 1));
    expect(questions[4]).toMatch(/design guidelines: .*FAIL/);

    // In the records, every change starts from what the one before it has left. The deployment comes last.
    const targets = s.output
      .records()
      .filter(({ type, outcome }) => type === "change_completed" && outcome === "success")
      .map((record) => record["targets"] as Record<string, unknown>);
    expect(targets.map(({ content_hash }) => content_hash)).toEqual(hashes);
    expect(targets.map(({ new_content_hash }) => new_content_hash)).toEqual([...hashes.slice(1), undefined]);
    expect(targets.at(-1)).toMatchObject({ saved_version: "1.0.8", task: TASK });
  });

  it("isn't deployed as long as SAP shows the content from before it, by which nobody can tell", async () => {
    s = await connectAudited({ env, onQuestion: () => ({ action: "accept", content: {} }) });
    const sap = tenant();
    s.recorder.respondWith(sap.respond);
    const before = (await done(READ, { ...FLOW, action: "list" })).summary?.content_hash;
    const saved = sap.artifacts["Integration acme_orders"]!;
    saved.shown = { ...saved.files };
    const change = { action: "replace_resource", path: SCRIPT, content: "return 2\n", expectedContentHash: before };
    expect((await done(CHANGE, { ...FLOW, ...change })).item?.["content_hash"]).toBeNull();

    const deploy = { action: "deploy", artifactId: "acme_orders" };
    const sent = () => sap.changes.filter(({ path }) => path.startsWith("Deploy")).length;
    const plan = { tool: DESIGN, arguments: deploy };
    for (const [tool, args] of [
      [DESIGN, deploy],
      // Also when the call names the saved version by its number.
      [DESIGN, { ...deploy, version: saved.version }],
      [DESIGN, { ...deploy, expectedContentHash: before }],
      ["sap_plan_change", plan],
    ] as const) {
      const { isError, text } = await call(tool, args);
      expect([isError, text]).toEqual([
        true,
        expect.stringContaining("[CONTENT_CHANGED] This server has sent a change"),
      ]);
    }
    // And when the archive names another version than SAP's list, so that the deployment would have no hash.
    saved.version = "1.0.9";
    expect((await call(DESIGN, deploy)).text).toContain("[CONTENT_CHANGED] This server has sent a change");
    expect(sent()).toBe(0);
    delete saved.shown;
    await done(DESIGN, deploy);
    expect(sent()).toBe(1);
  });

  it.each([
    ["was saved", 200, "1.0.7"],
    ["may have been saved", 500, "1.0.7"],
    ["of a draft was saved, which SAP names Active", 200, "Active"],
  ])("isn't deployed under the old number after a version %s", async (_what, status, old) => {
    s = await connectAudited({ env, onQuestion: () => ({ action: "accept", content: {} }) });
    const sap = tenant();
    const saved = sap.artifacts["Integration acme_orders"]!;
    let number = old;
    s.recorder.respondWith((request) => {
      const path = decodeURIComponent(request.url.pathname);
      const [, named] = /DesigntimeArtifacts\(Id='acme_orders',Version='([^']*)'\)$/.exec(path) ?? [];
      if (named !== undefined) {
        const Version = named === "active" ? number : named;
        return Response.json({ d: { Id: "acme_orders", PackageId: "acme", Version } });
      }
      const answer = sap.respond(request);
      return path.endsWith("SaveAsVersion") && status !== 200 ? sapError(status) : answer;
    });
    const before = (await done(READ, { ...FLOW, action: "list" })).summary?.content_hash;
    saved.shown = { ...saved.files };
    const version = { action: "save_version", newVersion: "1.0.8", expectedContentHash: before };
    expect((await call(CHANGE, { ...FLOW, ...version })).isError).toBe(status !== 200);

    const deploy = { action: "deploy", artifactId: "acme_orders" };
    expect(await call(DESIGN, deploy)).toMatchObject({
      isError: true,
      text: expect.stringContaining("[CONTENT_CHANGED] This server has sent a change") as string,
    });
    // Whoever names the number means that version.
    expect((await done(DESIGN, { ...deploy, version: "1.0.7" })).item?.untrusted.version).toBe("1.0.7");
    // SAP's list can have the new number before its archive has it.
    number = "1.0.8";
    const { item } = await done(DESIGN, deploy);
    expect([item?.untrusted.version, item?.["content_hash"]]).toEqual(["1.0.8", null]);
  });
});

describe("a deployment at the same time as a change", () => {
  const deploy = { action: "deploy", artifactId: "acme_orders" };
  const change = { ...FLOW, action: "replace_resource", path: SCRIPT, content: "return 2\n" };
  let saved: StoredArtifact;
  let before: string | undefined;
  /** The script that SAP had each time it was asked to deploy. */
  let deployed: unknown[];
  let onRequest: (request: string) => Promise<void> | undefined;

  beforeEach(async () => {
    const sap = tenant();
    saved = sap.artifacts["Integration acme_orders"]!;
    deployed = [];
    onRequest = () => undefined;
    s = await connectAudited({
      env,
      onQuestion: () => ({ action: "accept", content: {} }),
      beforeRequest: (url, init) => onRequest(`${init?.method ?? "GET"} ${url}`),
    });
    s.recorder.respondWith((request) => {
      if (request.url.pathname.endsWith("/DeployIntegrationDesigntimeArtifact")) deployed.push(saved.files[SCRIPT]);
      return sap.respond(request);
    });
    before = (await done(READ, { ...FLOW, action: "list" })).summary?.content_hash;
  });

  /** Makes another call when the first one is about to send a certain request, and gives it the time to overtake. */
  function meet<T>(isIt: (request: string) => boolean, other: () => Promise<T>): () => Promise<T> | undefined {
    let result: Promise<T> | undefined;
    onRequest = async (request) => {
      if (result || !isIt(request)) return;
      result = other();
      await Promise.race([result, new Promise((resolve) => setTimeout(resolve, 300))]);
    };
    return () => result;
  }

  it.each([
    ["of the current state", {}],
    ["of a version that it names", { version: "1.0.7" }],
  ])("waits for its end if it is one %s, and then finds that SAP doesn't show it yet", async (_what, version) => {
    saved.shown = { ...saved.files };
    let isMade = false;
    const deployment = meet(
      (request) => (isMade ||= request.startsWith("PUT ")) && request.endsWith("/$value"),
      () => call(DESIGN, { ...deploy, ...version }),
    );
    await done(CHANGE, { ...change, expectedContentHash: before });
    expect((await deployment())?.text).toContain("[CONTENT_CHANGED] This server has sent a change");
    expect(deployed).toEqual([]);
  });

  it("is what the change waits for, so SAP deploys what the result names", async () => {
    const changed = meet(
      (request) => request.includes("/DeployIntegrationDesigntimeArtifact"),
      () => call(CHANGE, { ...change, expectedContentHash: before }),
    );
    expect((await done(DESIGN, deploy)).item?.["content_hash"]).toBe(before);
    expect(deployed).toEqual(["def a = 1\nreturn a\n"]);
    expect((await changed())?.isError).toBe(false);
    expect(saved.files[SCRIPT]?.toString()).toBe("return 2\n");
  });

  it("isn't sent any more if its caller has given up while it waited", async () => {
    const caller = new AbortController();
    const deployment = meet(
      (request) => request.startsWith("PUT "),
      async () => {
        setTimeout(() => caller.abort(), 50);
        const calling = s.client.callTool({ name: DESIGN, arguments: deploy }, { signal: caller.signal });
        await expect(calling).rejects.toThrow();
      },
    );
    await done(CHANGE, { ...change, expectedContentHash: before });
    await deployment();
    // This one comes after it.
    expect((await call(DESIGN, { ...deploy, expectedContentHash: before })).text).toContain("[CONTENT_CHANGED]");
    expect(deployed).toEqual([]);
  });
});
