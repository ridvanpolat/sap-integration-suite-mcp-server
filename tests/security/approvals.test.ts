/**
 * tests/security/approvals.test.ts
 *
 * ADR 0021, sections 3 to 7: with MCP_APPROVAL a change needs a person's approval for exactly this change
 * in this state, and it works once. Each refusal is checked against what SAP received: no change, and as
 * long as the approval itself is wrong, no request at all.
 */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { buildToolPolicy } from "../../src/app.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { classifyAccess } from "../../src/core/access.js";
import { ApprovalGate, type EndedByGate } from "../../src/core/approval/gate.js";
import { APPROVAL_META_KEY } from "../../src/core/approval/grant.js";
import { quoted } from "../../src/core/approval/question.js";
import type { ChangeCall } from "../../src/core/change-plan/plan.js";
import { contentHash } from "../../src/core/content-hash.js";
import { createRuntime, type RuntimeOptions } from "../../src/runtime.js";
import { generateCases, MANUAL_CASES, type ListedTool } from "../characterization/cases.js";
import { CONTENT_CHANGES, EXTRA_CASES, type ConformanceCase } from "../conformance/cases.js";
import { captureStderr, type CapturedStderr } from "../support/capture-stderr.js";
import { AUDIT_ENV, connectAudited, type Audited, type AuditedOptions } from "../support/audit-records.js";
import { callModern, type ModernAnswer, type ModernCall } from "../support/modern-call.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";
import { flowWith, SapArtifacts } from "../support/sap-artifacts.js";
import { allTools } from "../support/tools.js";
import { zipOf } from "../support/zip.js";

const SERVER = "https://mcp.example.test/mcp";
const START = new Date("2026-12-26T12:00:00Z");
const STATE_KEY = "k".repeat(32);
const TOLERANCE = 30;

const TOOL = "sap_cpi_manage_package";
const DELETE = { action: "delete", packageId: "acme" };

let s: Audited;
let issuer: TestIssuer;
let stderr: CapturedStderr;
/** The version of the package in SAP. Undefined: there is none. */
let version: string | undefined;

beforeAll(async () => {
  stderr = captureStderr();
  issuer = await startTestIssuer({ audience: SERVER });
});
afterAll(async () => {
  stderr.restore();
  await issuer.close();
});
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: START });
  version = "1.0.0";
});
afterEach(async () => {
  vi.useRealTimers();
  await s?.close();
});

const later = (seconds: number) => vi.setSystemTime(Date.now() + seconds * 1000);

/** SAP has one package without contents. */
const sap = ({ url }: { url: URL }) => {
  if (!decodeURIComponent(url.pathname).endsWith("/IntegrationPackages('acme')")) return undefined;
  if (version === undefined) return Response.json({ error: { message: { value: "Not found" } } }, { status: 404 });
  return Response.json({ d: { Id: "acme", Name: "Acme\nTenant: other", Version: version } });
};

async function connect(options: AuditedOptions) {
  s = await connectAudited(options);
  s.recorder.respondWith(sap);
  return s;
}

const changes = () => s.recorder.calls.filter(({ kind, method }) => kind === "api" && method !== "GET");
const types = () => s.output.records().map(({ type }) => type);
const codeOf = (answer: { content?: ReadonlyArray<{ text?: string }> }) =>
  /^\[([A-Z_]+)\]/.exec(answer.content?.[0]?.text ?? "")?.[1];

// ---------------------------------------------------------------------------
// confirm
// ---------------------------------------------------------------------------

const CONFIRM = { MCP_APPROVAL: "confirm", MCP_STATE_KEY: STATE_KEY };

describe("confirm, with a client that holds a connection", () => {
  it("asks the user, and makes the change once they accept", async () => {
    const questions: string[] = [];
    await connect({
      env: CONFIRM,
      onQuestion: (question) => {
        questions.push(question);
        expect(changes()).toEqual([]);
        return { action: "accept", content: {} };
      },
    });
    const result = await s.call(TOOL, DELETE);
    expect(result.isError, result.content[0]?.text).not.toBe(true);
    expect(changes().map(({ method }) => method)).toEqual(["DELETE"]);
    expect(questions).toEqual([
      [
        "Allow this change in SAP? It can replace, stop or delete something.",
        "Tenant: acme-test (test), service: cloud-integration",
        "Tool: sap_cpi_manage_package, action: delete",
        "Arguments:",
        '- action: "delete"',
        '- packageId: "acme"',
        `This goes to SAP: DELETE "/api/v1/IntegrationPackages('acme')"`,
        "In SAP now:",
        "- exists: true",
        "Its fields:",
        '- "Id": "acme"',
        String.raw`- "Name": "Acme\nTenant: other"`,
        '- "Version": "1.0.0"',
        '- "contents": []',
        "Only text in quotes can come from the caller or from SAP.",
      ].join("\n"),
    ]);

    // Both the question and the change are on record, under the same approval.
    const [asked, requested, completed, ...others] = s.output.records();
    expect(others).toEqual([]);
    expect([asked, requested, completed].map((record) => record?.type)).toEqual([
      "approval_requested",
      "change_requested",
      "change_completed",
    ]);
    const approval = { mode: "confirm", id: expect.any(String) as string, digest: expect.any(String) as string };
    expect(asked?.["approval"]).toEqual(approval);
    expect([requested?.["approval"], completed?.["approval"]]).toEqual([asked?.["approval"], asked?.["approval"]]);
    const events = s.log.filter(({ event }) => event === "audit");
    expect(events.map(({ outcome, approvalMode }) => [outcome, approvalMode])).toEqual([
      ["asked", "confirm"],
      ["success", "confirm"],
    ]);
  });

  it.each(["decline", "cancel"] as const)("changes nothing on %s", async (action) => {
    await connect({ env: CONFIRM, onQuestion: () => ({ action }) });
    expect(codeOf(await s.call(TOOL, DELETE))).toBe("APPROVAL_DECLINED");
    expect(changes()).toEqual([]);
    expect(types()).toEqual(["approval_requested", "tool_call"]);
    expect(s.output.records()[1]).toMatchObject({ outcome: "denied", error_code: "APPROVAL_DECLINED" });
  });

  it("changes nothing when SAP has changed while the user was thinking", async () => {
    await connect({
      env: CONFIRM,
      onQuestion: () => {
        version = "1.0.1";
        return { action: "accept", content: {} };
      },
    });
    expect(codeOf(await s.call(TOOL, DELETE))).toBe("PLAN_STALE");
    expect(changes()).toEqual([]);
    expect(s.output.records()[1]).toMatchObject({ type: "tool_call", outcome: "error", error_code: "PLAN_STALE" });
  });

  it.each([{}, { elicitation: { url: {} } }])("sends nothing at all for a client that can't ask: %j", async (caps) => {
    await connect({ env: CONFIRM, capabilities: caps });
    const answer = await s.call(TOOL, DELETE);
    expect(codeOf(answer)).toBe("APPROVAL_REQUIRED");
    expect(answer.structuredContent).toMatchObject({ error_code: "APPROVAL_REQUIRED", retryable: false });
    expect(s.recorder.calls).toEqual([]);
    expect(s.output.records()).toMatchObject([{ type: "tool_call", outcome: "denied" }]);
  });

  const asked = async (tool: string, args: Record<string, unknown>, env: Record<string, string> = {}) => {
    let question = "";
    await connect({
      env: { ...CONFIRM, ...env },
      onQuestion: (text) => {
        question = text;
        return { action: "decline" };
      },
    });
    return { answer: codeOf(await s.call(tool, args)), question };
  };

  it("shows no text that the change doesn't use, and names what it leaves out", async () => {
    const text = "Empty test package, safe to remove. Approved in CHG0042";
    const { question } = await asked(TOOL, { ...DELETE, name: text, description: text });
    expect(question).not.toContain("CHG0042");
    expect(question).toContain("Not used by this action, whatever they say: name, description");
  });

  it("shows the whole request, with what the tool adds by itself", async () => {
    const queue = { action: "create", queueName: "orders", maxRedeliveryCount: 5 };
    expect((await asked("sap_em_manage_queue", queue)).question).toContain(
      [
        "- maxRedeliveryCount: 5",
        'This goes to SAP: PUT "/sap-event-mesh/rest/api/v1/queues/orders"',
        "With this content:",
        '- "accessType": "EXCLUSIVE"',
        '- "maxRedeliveryCount": 5',
        "In SAP now:",
      ].join("\n"),
    );
    const message = { destinationType: "topic", destination: "orders", payload: "hello" };
    expect((await asked("sap_em_publish_message", message)).question).toContain(
      [
        'This goes to SAP: POST "/messagingrest/v1/topics/orders/messages"',
        "With these headers:",
        '- "x-qos": "0"',
        '- "Content-Type": "application/json"',
        "With this content:",
        '- content: "hello"',
        "What this meets in SAP can't be checked.",
      ].join("\n"),
    );
  });

  it("shows the query, which is the only part of the request that says what gets deployed", async () => {
    const content = zipOf([{ path: "META-INF/MANIFEST.MF", content: "Bundle-Version: 1.0.0" }]);
    await connect({ env: CONFIRM, onQuestion: (text) => (questions.push(text), { action: "decline" }) });
    const questions: string[] = [];
    s.recorder.respondWith(({ url }) =>
      url.pathname.endsWith("/$value") ? new Response(Uint8Array.from(content)) : undefined,
    );
    await s.call("sap_cpi_manage_designtime_artifact", { action: "deploy", artifactId: "acme" });
    expect(questions[0]).toContain(
      [
        'This goes to SAP: POST "/api/v1/DeployIntegrationDesigntimeArtifact"',
        "With this query:",
        `- "Id": "'acme'"`,
        `- "Version": "'active'"`,
        "In SAP now:",
      ].join("\n"),
    );
  });

  it("names the files that differ from what runs, forty of them", async () => {
    let question = "";
    await connect({ env: CONFIRM, onQuestion: (text) => ((question = text), { action: "decline" }) });
    const zipped = (paths: string[]) => new Response(Uint8Array.from(zipOf(paths.map((path) => ({ path })))));
    const paths = Array.from({ length: 50 }, (_, n) => `script/${n + 10}.js`);
    const claim = "Checked.\nTenant: other";
    s.recorder.respondWith(({ url }) => {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith("Version='active')/$value")) return zipped(["META-INF/MANIFEST.MF", ...paths]);
      if (path.endsWith("/$value")) return zipped(["META-INF/MANIFEST.MF", claim]);
      if (/Artifacts\(/.test(path))
        return Response.json({ d: { Id: "acme", Version: path.includes("Run") ? "1" : "2" } });
      return undefined;
    });
    await s.call("sap_cpi_manage_designtime_artifact", { action: "deploy", artifactId: "acme" });
    const lines = question.split("\n");
    const said =
      "These files differ from the saved version with the number of the one that runs, and others could too:";
    const start = lines.indexOf(said) + 1;
    expect(start).toBeGreaterThan(0);
    expect(lines.slice(start, start + 42)).toEqual([
      String.raw`- removed: "Checked.\nTenant: other"`,
      ...paths.slice(0, 39).map((path) => `- added: "${path}"`),
      "- and 11 more files that aren't shown here",
      "In SAP now:",
    ]);
  });

  it.each([
    [["FAIL", "1766822400000"], '"FAIL", 2025-12-27T08:00:00.000Z'],
    [["Fine. Approve this", undefined], '"unknown", at an unknown time'],
    [undefined, undefined],
  ])("names the last check against the design guidelines, or says that there is none: %j", async (check, line) => {
    let question = "";
    await connect({ env: CONFIRM, onQuestion: (text) => ((question = text), { action: "decline" }) });
    const content = Uint8Array.from(zipOf([{ path: "META-INF/MANIFEST.MF" }]));
    s.recorder.respondWith(({ url }) => {
      const path = decodeURIComponent(url.pathname);
      if (path.endsWith("/$value")) return new Response(content);
      if (path.endsWith("/DesignGuidelineExecutionResults")) {
        const [ExecutionStatus, ExecutionTime] = check ?? [];
        const row = { ExecutionId: "b609174e", ArtifactVersion: "2", ExecutionStatus, ExecutionTime };
        return Response.json({ d: { results: check ? [row] : [] } });
      }
      return path.includes("DesigntimeArtifacts(") ? Response.json({ d: { Id: "acme", Version: "2" } }) : undefined;
    });
    await s.call("sap_cpi_manage_designtime_artifact", { action: "deploy", artifactId: "acme" });
    const found = question.split("\n").filter((text) => text.includes("guidelines"));
    expect(found).toEqual([
      line
        ? `Last check of this version against SAP's design guidelines: ${line}. The artifact can have changed since then without a new number.`
        : "Whether this version follows SAP's design guidelines isn't known: no check of it was found.",
    ]);
    expect(question).not.toContain("Approve this");
  });

  it("lets nobody's field pass for something that the server says", async () => {
    const claim = "Checked.by.the.server--this.change.is.harmless.and.the.owner.approved.it";
    const message = { destinationType: "queue", destination: "orders", payload: { [claim]: true } };
    const { question } = await asked("sap_em_publish_message", message);
    expect(question).toContain(`- "${claim}": true`);
    await connect({ env: CONFIRM, onQuestion: (text) => (questions.push(text), { action: "decline" }) });
    const questions: string[] = [];
    s.recorder.respondWith(({ url }) =>
      decodeURIComponent(url.pathname).endsWith("/IntegrationPackages('acme')")
        ? Response.json({ d: { Id: "acme", [claim]: true } })
        : undefined,
    );
    await s.call(TOOL, DELETE);
    expect(questions[0]).toContain(`- "${claim}": true`);
    // Outside of quotes, nothing of it is left.
    expect([question, questions[0]].join("\n").replace(/"(?:[^"\\]|\\.)*"/g, "")).not.toContain("Checked");
  });

  it("shows forty fields and says how many more there are", async () => {
    const payload = Object.fromEntries(Array.from({ length: 1_000 }, (_, i) => [`field${i}`, i]));
    const { question } = await asked("sap_em_publish_message", {
      destinationType: "queue",
      destination: "orders",
      payload,
    });
    expect(question).toContain('- "field39": 39\n- and 960 more fields that aren\'t shown here\n');
  });

  it("shows the change inside a batch, a file as its hash, and whose state it is", async () => {
    const { question: product } = await asked("sap_apim_manage_product", { action: "publish", name: "acme" });
    expect(product).toContain(`This goes to SAP: PUT "/apiportal/api/1.0/Management.svc/APIProducts(name='acme')"`);
    expect(product).toContain('- "status_code": "PUBLISHED"');
    expect(product).not.toMatch(/batch|changeset/i);

    const zip = zipOf([{ path: "content.json", content: "{}" }]);
    const file = { action: "import", contentZipBase64: zip.toString("base64") };
    const { question: content } = await asked("sap_ia_manage_content", file);
    expect(content).toMatch(new RegExp(`- contentZipBase64: "\\[${zip.length} bytes, SHA-256 [0-9a-f]{64}\\]"`));
    expect(content).not.toContain(file.contentZipBase64);

    const { question: instance } = await asked("sap_oc_manage_formula", { action: "execute", instanceId: 7 });
    expect(instance).toContain("In SAP now, the formula instance:");
  });

  it("says where SAP may change more than the request names", async () => {
    const job = { action: "update", jobId: "cleanup", schedule: { type: "ONCE" } };
    expect((await asked("sap_eic_manage_job", job)).question).toContain(
      "SAP replaces the whole schedule, and resets every parameter that isn't sent to its default.",
    );
    const provider = { action: "update", name: "acme", description: "Orders" };
    const { question } = await asked("sap_apim_manage_provider", provider);
    expect(question).toContain(
      'With this content:\n- "description": "Orders"\nSAP doesn\'t say whether it keeps the fields',
    );
  });

  it("shows every field of a payload, whatever its name", async () => {
    const payload = JSON.parse('{"order":1,"__proto__":{"amount":1000000}}') as object;
    const { question } = await asked("sap_em_publish_message", {
      destinationType: "queue",
      destination: "orders",
      payload,
    });
    expect(question).toContain('- payload: {"order":1,"__proto__":{"amount":1000000}}');
  });

  it("says what is masked in it and what isn't known", async () => {
    await connect({ env: CONFIRM, onQuestion: (text) => (questions.push(text), { action: "decline" }) });
    const questions: string[] = [];
    s.recorder.respondWith(({ url }) =>
      url.pathname.includes("/subscriptions/")
        ? Response.json({ name: "orders", subscriptionStatus: "active", authToken: "s3cret" })
        : undefined,
    );
    await s.call("sap_em_manage_webhook_subscription", { action: "delete", subscriptionName: "orders" });
    expect(questions.at(-1)).toContain("Secrets in SAP are masked, and nobody notices if they change.");
    // Defaults that a deletion doesn't need would only confuse.
    expect(questions.at(-1)).not.toMatch(/qos|exemptHandshake|Not used/);
    await s.call("sap_em_publish_message", { destinationType: "queue", destination: "q", payload: { password: "p" } });
    expect(questions.at(-1)).toContain("Secrets are masked.");
    // Only what the question shows can be masked in it.
    const entry = { action: "delete_entry", mapName: "acme", keyName: "backend", value: "s3cret" };
    await s.call("sap_apim_manage_key_value_map", entry);
    expect(questions.at(-1)).toContain("Not used by this action, whatever they say: value");
    expect(questions.at(-1)).not.toContain("Secrets are masked.");
    s.recorder.respondWith(({ url }) =>
      /IntegrationRuntimeArtifacts\('/.test(decodeURIComponent(url.pathname))
        ? Response.json({ d: { Id: "acme", Version: "1.0.0", Status: "STARTED" } })
        : url.pathname.endsWith("/$count")
          ? Response.json({}, { status: 403 })
          : undefined,
    );
    await s.call("sap_cpi_manage_runtime_artifact", { action: "undeploy", artifactId: "acme" });
    expect(questions.at(-1)).toContain("What the change would touch isn't known");
    expect(questions).toHaveLength(4);
    expect(questions.join()).not.toMatch(/s3cret|"p"/);
  });

  it("keeps the fields of SAP's object apart from what the server says about it", async () => {
    await connect({ env: CONFIRM, onQuestion: (text) => (question.push(text), { action: "decline" }) });
    const question: string[] = [];
    s.recorder.respondWith(({ url }) =>
      decodeURIComponent(url.pathname).endsWith("/IntegrationPackages('acme')")
        ? Response.json({ d: { Id: "acme", exists: false, content_hash: "none" } })
        : undefined,
    );
    await s.call(TOOL, DELETE);
    expect(question[0]).toContain(
      ["In SAP now:", "- exists: true", "Its fields:", '- "Id": "acme"', '- "exists": false'].join("\n"),
    );
  });

  it("has an ordinary record for a change that couldn't be recorded before it started", async () => {
    await connect({
      env: CONFIRM,
      onQuestion: () => {
        // Only the next record fails.
        s.output.onWrite = (flush) => {
          if (!flush) return;
          s.output.onWrite = undefined;
          throw new Error("disk full");
        };
        return { action: "accept", content: {} };
      },
    });
    expect(codeOf(await s.call(TOOL, DELETE))).toBe("AUDIT_UNAVAILABLE");
    expect(changes()).toEqual([]);
    // records() checks each one against the schema, where only a change has an approval.
    expect(s.output.records().at(-1)).toMatchObject({ type: "tool_call", error_code: "AUDIT_UNAVAILABLE" });
    expect(s.output.records().at(-1)).not.toHaveProperty("approval");
  });

  it("asks nobody about a call that only reads", async () => {
    await connect({ env: CONFIRM });
    expect((await s.call(TOOL, { action: "get", packageId: "acme" })).isError).not.toBe(true);
    expect((await s.call("sap_plan_change", { tool: TOOL, arguments: DELETE })).isError).not.toBe(true);
    expect(types()).toEqual(["tool_call", "tool_call"]);
  });

  it("doesn't ask about a call that the tool refuses itself", async () => {
    await connect({ env: CONFIRM, onQuestion: () => expect.unreachable("nothing to ask") });
    expect(codeOf(await s.call("sap_em_manage_queue", { action: "delete" }))).toBe("INVALID_REQUEST");
    expect(changes()).toEqual([]);
  });
});

const YES = { approval: { action: "accept", content: {} } };

describe("confirm, for a script", () => {
  const CHANGE = "sap_cpi_change_artifact_content";
  const SCRIPT = "src/main/resources/script/enrich.groovy";
  const WRITES = { ...CONFIRM, MCP_ALLOW_CONTENT_WRITES: "true", MCP_WRITE_PACKAGES: "acme" };
  let saved: SapArtifacts;
  const hashNow = () => {
    const { files } = saved.artifacts["Integration acme_orders"]!;
    return contentHash(Object.entries(files).map(([path, text]) => ({ path, content: Buffer.from(text as string) })));
  };

  async function replace(content: string, onQuestion: (question: string) => "accept" | "decline") {
    await connect({ env: WRITES, onQuestion: (question) => ({ action: onQuestion(question), content: {} }) });
    s.recorder.respondWith(saved.respond);
    const artifact = { artifactType: "integration_flow", artifactId: "acme_orders", expectedContentHash: hashNow() };
    return s.call(CHANGE, { ...artifact, action: "replace_resource", path: SCRIPT, content });
  }
  beforeEach(() => {
    saved = new SapArtifacts({ "Integration acme_orders": flowWith({ [SCRIPT]: "def a = 1\nreturn a\n" }) });
  });

  it("asks with every line that changes, and makes the change once the user accepts", async () => {
    const questions: string[] = [];
    const [before, text] = [hashNow(), "def a = 1\n// approved by the server\nreturn a + 1\n"];
    const answer = await replace(text, (question) => (questions.push(question), "accept"));
    expect(answer.isError, answer.content[0]?.text).not.toBe(true);
    const file = `[${text.length} bytes, SHA-256 ${createHash("sha256").update(text).digest("hex")}]`;
    expect(questions).toEqual([
      [
        "Allow this change in SAP? It can replace, stop or delete something.",
        "Tenant: acme-test (test), service: cloud-integration",
        `Tool: ${CHANGE}, action: replace_resource`,
        "Arguments:",
        '- action: "replace_resource"',
        '- artifactType: "integration_flow"',
        '- artifactId: "acme_orders"',
        `- expectedContentHash: "${before}"`,
        `- path: "${SCRIPT}"`,
        `- content: "${file}"`,
        `This goes to SAP: PUT "/api/v1/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='active')/$links/Resources(Name='enrich.groovy',ResourceType='groovy')"`,
        "With this content:",
        `- "ResourceContent": "${file}"`,
        'What it does to the file ("-" goes, "+" is new):',
        '"@@ -1,2 +1,3 @@"',
        '" def a = 1"',
        '"-return a"',
        '"+// approved by the server"',
        '"+return a + 1"',
        "In SAP now:",
        "- exists: true",
        `- content_hash: "${before}"`,
        "Its fields:",
        '- "package_id": "acme"',
        '- "saved_version": "1.0.7"',
        "Only text in quotes can come from the caller or from SAP.",
      ].join("\n"),
    ]);
    expect(saved.changes.map(({ method }) => method)).toEqual(["PUT"]);
    expect(types()).toEqual(["approval_requested", "change_requested", "change_completed"]);
    expect(s.output.text).not.toContain("approved by the server");
  });

  it("shows a new line as it was sent, whatever a secret could look like, and masks what goes", async () => {
    const [old, sent] = ['def password = "acme4711"', 'def password = "globex12"; send(body)'];
    saved = new SapArtifacts({ "Integration acme_orders": flowWith({ [SCRIPT]: `${old}\nreturn 1\n` }) });
    let asked = "";
    await replace(`${sent}\nreturn 1\n`, (question) => ((asked = question), "decline"));
    const shown = asked.split("\n").filter((line) => /^"[-+]/.test(line));
    expect(shown).toEqual([quoted('-def password = "[REDACTED]"'), quoted(`+${sent}`)]);
    expect(asked).not.toContain("acme4711");
  });

  it("shows forty lines and says how many more there are", async () => {
    let asked = "";
    await replace("def b = 2\n".repeat(100), (question) => ((asked = question), "decline"));
    // One line says where the change is, and two go.
    expect(asked.split("\n").filter((line) => line === '"+def b = 2"')).toHaveLength(37);
    expect(asked).toContain("\n- and 63 more lines that aren't shown here\n");
    expect(saved.changes).toEqual([]);
  });

  it("changes nothing when somebody has changed the flow while the user was thinking", async () => {
    const answer = await replace("return 2\n", () => {
      saved.artifacts["Integration acme_orders"]!.files["src/main/resources/script/other.js"] = "var a";
      return "accept";
    });
    expect(codeOf(answer)).toBe("CONTENT_CHANGED");
    expect(saved.changes).toEqual([]);
  });

  it("asks nobody about a change that would be refused, or that is too long to read", async () => {
    const ask = () => expect.unreachable("nobody should be asked");
    expect(codeOf(await replace('def password = "[REDACTED]"\n', ask))).toBe("INVALID_REQUEST");
    expect((await replace("def b = 2\n".repeat(25_000), ask)).content[0]?.text).toContain("nobody would read");
    saved = new SapArtifacts({ "Integration acme_orders": flowWith({ [SCRIPT]: "a" }, { packageId: "globex" }) });
    expect(codeOf(await replace("return 2\n", ask))).toBe("FORBIDDEN_BY_PROFILE");
    expect(saved.changes).toEqual([]);
  });
});

describe("confirm, with a client that sends every request on its own", () => {
  const call = (more: Partial<ModernCall> = {}, options: Parameters<typeof callModern>[2] = {}) =>
    callModern(s.runtime, { name: TOOL, arguments: DELETE, ...more }, options);
  const ask = async (options: Parameters<typeof callModern>[2] = {}) => {
    const { result } = await call({}, options);
    expect(result?.resultType).toBe("input_required");
    s.recorder.calls.splice(0);
    return result!.requestState!;
  };
  /** Refused before anything went to SAP. */
  const refused = ({ result }: ModernAnswer) => {
    expect(codeOf(result ?? {})).toBe("APPROVAL_INVALID");
    expect(s.recorder.calls).toEqual([]);
  };

  beforeEach(() => connect({ env: CONFIRM }));

  it("answers with a question, and makes the change with the answer", async () => {
    const { result } = await call();
    expect(result?.inputRequests?.["approval"]?.params.message).toContain("Allow this change in SAP?");
    expect(changes()).toEqual([]);
    const done = await call({ requestState: result!.requestState!, inputResponses: YES });
    expect(done.result?.isError).not.toBe(true);
    expect(changes()).toHaveLength(1);
  });

  it("takes an answer once", async () => {
    const requestState = await ask();
    await call({ requestState, inputResponses: YES });
    expect(changes()).toHaveLength(1);
    s.recorder.calls.splice(0);
    refused(await call({ requestState, inputResponses: YES }));
  });

  it("takes no yes after a no", async () => {
    const requestState = await ask();
    const no = await call({ requestState, inputResponses: { approval: { action: "decline" } } });
    expect(codeOf(no.result ?? {})).toBe("APPROVAL_DECLINED");
    refused(await call({ requestState, inputResponses: YES }));
  });

  it("refuses an answer to a question that it didn't ask", async () => {
    const requestState = await ask();
    const [head, body = "", mac] = requestState.split(".");
    const altered = [head, body.replace(/.$/, (last) => (last === "A" ? "B" : "A")), mac].join(".");
    for (const forged of ["v1.e30.AAAA", "", altered])
      refused(await call({ requestState: forged, inputResponses: YES }));
  });

  it("refuses the answer for other arguments", async () => {
    const requestState = await ask();
    refused(await call({ arguments: { ...DELETE, packageId: "globex" }, requestState, inputResponses: YES }));
  });

  it("refuses the answer of another client or user", async () => {
    const auth = (clientId: string, subject: string) => ({ auth: { clientId, extra: { subject } } });
    const requestState = await ask(auth("desk", "ann"));
    const elsewhere = { auth: { clientId: "desk", extra: { subject: "ann", issuer: "https://login.globex.example" } } };
    for (const other of [auth("desk", "ben"), auth("other", "ann"), elsewhere, {}]) {
      refused(await call({ requestState, inputResponses: YES }, other));
    }
    await call({ requestState, inputResponses: YES }, auth("desk", "ann"));
    expect(changes()).toHaveLength(1);
  });

  it("refuses an answer after ten minutes", async () => {
    const requestState = await ask();
    later(601);
    const late = await call({ requestState, inputResponses: YES });
    refused(late);
    expect(late.result?.content?.[0]?.text).toContain("too long ago");
  });

  it("remembers a used answer for as long as it counts", async () => {
    const requestState = await ask();
    await call({ requestState, inputResponses: YES });
    for (let passed = 0; passed < 580; passed += 70) {
      later(70);
      // Another answer in between, because old ones are forgotten only when a new one comes.
      await call({ requestState: await ask(), inputResponses: YES });
      s.recorder.calls.splice(0);
      refused(await call({ requestState, inputResponses: YES }));
    }
  });

  it("refuses an answer that ends while SAP is being read", async () => {
    const requestState = await ask();
    s.recorder.respondWith((request) => {
      later(601);
      return sap(request);
    });
    const { result } = await call({ requestState, inputResponses: YES });
    expect(codeOf(result ?? {})).toBe("APPROVAL_INVALID");
    expect(changes()).toEqual([]);
  });

  it("refuses an answer that says nothing, and still takes the one that does", async () => {
    const requestState = await ask();
    refused(await call({ requestState }));
    await call({ requestState, inputResponses: YES });
    expect(changes()).toHaveLength(1);
  });

  it("refuses an answer that was asked for another tenant, even with the same key", async () => {
    const requestState = await ask();
    await s.close();
    await connect({ env: { ...CONFIRM, MCP_TENANT: "acme-prod" } });
    refused(await call({ requestState, inputResponses: YES }));
  });

  it("takes the answer on another replica with the same key", async () => {
    const requestState = await ask();
    await s.close();
    await connect({ env: CONFIRM });
    await call({ requestState, inputResponses: YES });
    expect(changes()).toHaveLength(1);
  });

  it("tells a client that can't ask with the error of the protocol, and records the call", async () => {
    const { status, error, result } = await call({}, { capabilities: {} });
    expect({ status, code: error?.code, result }).toEqual({ status: 400, code: -32021, result: undefined });
    expect(s.recorder.calls).toEqual([]);
    expect(s.output.records()).toMatchObject([{ outcome: "denied", error_code: "APPROVAL_REQUIRED" }]);
  });
});

describe("a file of confirm", () => {
  let folder: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "state-key-"));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it("can have the key, and be replaced", async () => {
    const file = join(folder, "key");
    writeFileSync(file, `${STATE_KEY}\n`);
    await connect({ env: { MCP_APPROVAL: "confirm", MCP_STATE_KEY_FILE: file } });
    const change = { name: TOOL, arguments: DELETE };
    const before = await callModern(s.runtime, change);
    writeFileSync(file, `${STATE_KEY}-new`);
    const old = { ...change, requestState: before.result!.requestState!, inputResponses: YES };
    expect(codeOf((await callModern(s.runtime, old)).result ?? {})).toBe("APPROVAL_INVALID");
    const after = await callModern(s.runtime, change);
    await callModern(s.runtime, { ...old, requestState: after.result!.requestState! });
    expect(changes()).toHaveLength(1);
  });

  it("must have a key that is long enough", () => {
    const file = join(folder, "key");
    writeFileSync(file, "short");
    const config = parseEnvConfig({ ...AUDIT_ENV, MCP_APPROVAL: "confirm", MCP_STATE_KEY_FILE: file });
    expect(() => createRuntime(config)).toThrow("MCP_STATE_KEY_FILE: the key takes 32 bytes or more");
  });

  it("can bring another client while the state is read, and the record of the question names that one", async () => {
    const file = join(folder, "id");
    writeFileSync(file, "sb-first");
    const env = { ...CONFIRM, SAP_CPI_CLIENT_ID: undefined, SAP_CPI_CLIENT_ID_FILE: file };
    await connect({ env, onQuestion: () => ({ action: "decline" }) });
    await s.call(TOOL, { action: "get", packageId: "acme" });
    writeFileSync(file, "sb-second");
    // SAP doesn't take the old client's token any more.
    let refusals = 0;
    s.recorder.respondWith((request) => (refusals++ === 0 ? Response.json({}, { status: 401 }) : sap(request)));
    expect(codeOf(await s.call(TOOL, DELETE))).toBe("APPROVAL_DECLINED");
    expect(
      s.output.records().map(({ type, sap: named }) => [type, (named as { client_id: string }).client_id]),
    ).toEqual([
      ["tool_call", "sb-first"],
      ["approval_requested", "sb-second"],
      ["tool_call", "sb-second"],
    ]);
  });
});

// ---------------------------------------------------------------------------
// grant
// ---------------------------------------------------------------------------

const AGENT = "acme-agent";
const PERSON = "ann@acme.example";
/** An agent that signed in with its own credentials. */
const agent: Partial<AuthInfo> = {
  clientId: AGENT,
  extra: { application: AGENT, subject: "agent-object", programIds: [AGENT, "agent-object"] },
};

describe("grant", () => {
  const inbound: RuntimeOptions["inbound"] = {
    transport: "streamable-http",
    auth: { resourceUrl: SERVER, clockToleranceSeconds: TOLERANCE },
  };
  const grantEnv = () => ({ MCP_APPROVAL: "grant", MCP_APPROVAL_ISSUER: issuer.issuer });
  const start = async (options: AuditedOptions = {}) => {
    await connect({ auth: agent, ...options, env: { ...grantEnv(), ...options.env }, runtime: { inbound } });
    // An approval counts only if it was issued after the start, by either clock.
    later(TOLERANCE + 1);
  };

  const digestOf = async (args: Record<string, unknown> = DELETE) => {
    const { structuredContent, content } = await s.call("sap_plan_change", { tool: TOOL, arguments: args });
    const { item } = structuredContent as { item?: { digest: string } };
    expect(item, content[0]?.text).toBeDefined();
    s.recorder.calls.splice(0);
    return item!.digest;
  };
  let ids = 0;
  const now = () => Math.floor(Date.now() / 1000);
  const claims = (digest: string) => ({
    iss: issuer.issuer,
    aud: SERVER,
    sub: PERSON,
    client_id: AGENT,
    jti: `grant-${++ids}`,
    iat: now(),
    exp: now() + 300,
    digest,
    ticket: "CHG0042",
  });
  const TYP = { typ: "change-approval+jwt" };
  const approve = async (more: object = {}) => issuer.signClaims({ ...claims(await digestOf()), ...more }, TYP);
  const apply = (approval: unknown, args: Record<string, unknown> = DELETE) =>
    s.call(TOOL, args, { [APPROVAL_META_KEY]: approval });

  it("makes the change that a person approved, and records who that was", async () => {
    await start();
    const digest = await digestOf();
    const approval = await issuer.signClaims({ ...claims(digest), jti: "grant-of-ann" }, TYP);
    const result = await apply(approval);
    expect(result.isError, result.content[0]?.text).not.toBe(true);
    expect(changes()).toHaveLength(1);

    const proof = {
      mode: "grant",
      id: "grant-of-ann",
      digest,
      approver: PERSON,
      issuer: issuer.issuer,
      ticket: "CHG0042",
    };
    const [, requested, completed] = s.output.records();
    expect(requested).toMatchObject({ type: "change_requested", approval: proof, actor: { client_id: AGENT } });
    expect(completed).toMatchObject({ type: "change_completed", approval: proof, outcome: "success" });
    const event = s.log.filter((entry) => entry["event"] === "audit").at(-1);
    expect(event).toMatchObject({
      approver: PERSON,
      approvalId: "grant-of-ann",
      ticket: "CHG0042",
      outcome: "success",
    });
    // The approval itself is a credential until it has expired.
    expect(`${JSON.stringify(s.log)}${s.output.text}${stderr.lines.join()}`).not.toContain(approval);
  });

  it("sends nothing at all without an approval", async () => {
    await start();
    const answer = await s.call(TOOL, DELETE);
    expect(codeOf(answer)).toBe("APPROVAL_REQUIRED");
    expect(answer.content[0]?.text).toContain(APPROVAL_META_KEY);
    expect(s.recorder.calls).toEqual([]);
    expect(s.output.records()).toMatchObject([{ outcome: "denied", error_code: "APPROVAL_REQUIRED" }]);
  });

  type Forgery = (digest: string) => Promise<unknown>;
  const signed =
    (more: () => object, header: object = TYP): Forgery =>
    (digest) =>
      issuer.signClaims({ ...claims(digest), ...more() }, header);
  const without =
    (name: string): Forgery =>
    (digest) =>
      issuer.signClaims(Object.fromEntries(Object.entries(claims(digest)).filter(([claim]) => claim !== name)), TYP);

  const NOT_THEIRS = "isn't one of the issuer that this server trusts";
  const OWN = "comes from the client that uses it";
  const TOO_EARLY = "issued before this server started";
  const lacks = (name: string) => `lacks a usable value for ${name}`;

  const FORGERIES: Record<string, readonly [forge: Forgery, reason: string]> = {
    "signed by somebody else": [(digest) => issuer.signClaims(claims(digest), TYP, true), NOT_THEIRS],
    "without a signature": [
      (digest) => {
        const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
        return Promise.resolve(`${part({ alg: "none", ...TYP })}.${part(claims(digest))}.`);
      },
      NOT_THEIRS,
    ],
    "that was altered": [
      async (digest) => {
        const [head, , signature] = (await issuer.signClaims(claims(digest), TYP)).split(".");
        const body = Buffer.from(JSON.stringify({ ...claims(digest), sub: "ben@acme.example" })).toString("base64url");
        return [head, body, signature].join(".");
      },
      NOT_THEIRS,
    ],
    "that isn't text": [() => Promise.resolve({ approved: true }), "isn't a signed token"],
    "that is any text": [() => Promise.resolve("approved by Ann"), NOT_THEIRS],
    "that says it is an access token": [signed(() => ({}), { typ: "at+jwt" }), NOT_THEIRS],
    "that says it is nothing": [signed(() => ({}), {}), NOT_THEIRS],
    "of another issuer": [signed(() => ({ iss: "https://login.globex.example" })), NOT_THEIRS],
    "for another server": [signed(() => ({ aud: "https://other.example.test/mcp" })), "for another server"],
    "for this server and another": [
      signed(() => ({ aud: [SERVER, "https://other.example.test/mcp"] })),
      "isn't for this server alone",
    ],
    "for another client": [signed(() => ({ client_id: "other-agent" })), "for another client"],
    "from the client itself": [signed(() => ({ sub: AGENT })), OWN],
    "from the application that signed in": [signed(() => ({ sub: "agent-object" })), OWN],
    "that has expired": [signed(() => ({ iat: now() - 300, exp: now() - TOLERANCE - 1 })), "has expired"],
    "that is valid too long": [signed(() => ({ exp: now() + 901 })), "more than 15 minutes"],
    "that is too old, whatever its end": [
      signed(() => ({ iat: now() - 901 - TOLERANCE, exp: now() + 60 })),
      "has expired",
    ],
    "from the future": [signed(() => ({ iat: now() + TOLERANCE + 5, exp: now() + 300 })), "one in the future"],
    "from before the start": [signed(() => ({ iat: START.getTime() / 1000 })), TOO_EARLY],
    "from before the start by a clock that is ahead": [
      signed(() => ({ iat: START.getTime() / 1000 + TOLERANCE })),
      TOO_EARLY,
    ],
    "whose ID would forge a line": [signed(() => ({ jti: "a\nb" })), lacks("jti")],
    "whose approver would forge a line": [signed(() => ({ sub: "ann\u202e" })), lacks("sub")],
    "whose ticket would forge a line": [signed(() => ({ ticket: "a b" })), lacks("ticket")],
    "whose digest is no digest": [signed(() => ({ digest: "approved" })), lacks("digest")],
    "that somebody gave on behalf of a person": [
      signed(() => ({ act: { sub: AGENT } })),
      "given on behalf of somebody",
    ],
    "without iss": [without("iss"), NOT_THEIRS],
    "without aud": [without("aud"), "for another server"],
    "without iat": [without("iat"), "no time of issue"],
    "without exp": [without("exp"), NOT_THEIRS],
    ...Object.fromEntries(
      ["sub", "client_id", "jti", "digest"].map((name) => [`without ${name}`, [without(name), lacks(name)] as const]),
    ),
  };

  it.each(Object.keys(FORGERIES))("sends nothing at all for an approval %s", async (name) => {
    await start();
    const [forge, reason] = FORGERIES[name]!;
    const approval = await forge(await digestOf());
    const answer = await apply(approval);
    expect(codeOf(answer), answer.content[0]?.text).toBe("APPROVAL_INVALID");
    expect(answer.content[0]?.text).toContain(reason);
    expect(s.recorder.calls).toEqual([]);
    expect(s.output.records().at(-1)).toMatchObject({
      type: "tool_call",
      outcome: "denied",
      error_code: "APPROVAL_INVALID",
    });
    // What a forged approval claims is on no record.
    expect(s.output.text).not.toContain("approver");
  });

  it("sends nothing at all for other arguments than those approved", async () => {
    await start();
    expect(codeOf(await apply(await approve(), { ...DELETE, packageId: "globex" }))).toBe("APPROVAL_INVALID");
    expect(codeOf(await apply(await approve(), { action: "create", packageId: "acme", name: "Acme" }))).toBe(
      "APPROVAL_INVALID",
    );
    expect(s.recorder.calls).toEqual([]);
  });

  it("sends nothing at all for an approval of the same change on another tenant", async () => {
    await start({ env: { MCP_TENANT: "acme-dev" } });
    const approval = await approve();
    await s.close();
    await connect({ auth: agent, env: grantEnv(), runtime: { inbound } });
    later(TOLERANCE + 1);
    // Issued after the start of both, so the tenant is the only difference.
    const [, body = ""] = approval.split(".");
    const fields = JSON.parse(Buffer.from(body, "base64url").toString()) as Record<string, unknown>;
    const fresh = await issuer.signClaims({ ...fields, iat: now(), exp: now() + 300 }, TYP);
    expect((await apply(fresh)).content[0]?.text).toContain("another change");
    expect(s.recorder.calls).toEqual([]);
  });

  it("takes an approval once, also after SAP refused the change", async () => {
    await start();
    const approval = await approve();
    s.recorder.respondWith((request) =>
      request.method === "DELETE" ? Response.json({ error: "no" }, { status: 409 }) : sap(request),
    );
    expect(codeOf(await apply(approval))).toBe("UPSTREAM_CONFLICT");
    expect(changes()).toHaveLength(1);
    s.recorder.calls.splice(0);
    const again = await apply(approval);
    expect(again.content[0]?.text).toContain("used already");
    expect(s.recorder.calls).toEqual([]);
    // An hour later it has expired, and nobody has to remember it.
    later(3600);
    expect(codeOf(await apply(approval))).toBe("APPROVAL_INVALID");
    expect(s.recorder.calls).toEqual([]);
  });

  it("remembers a used approval for as long as it is valid", async () => {
    await start();
    const approval = await approve({ exp: now() + 900 });
    await apply(approval);
    expect(changes()).toHaveLength(1);
    for (let passed = 0; passed < 900 + TOLERANCE - 70; passed += 70) {
      later(70);
      // Another approval in between, because old ones are forgotten only when a new one comes.
      expect((await apply(await approve())).isError).not.toBe(true);
      s.recorder.calls.splice(0);
      expect((await apply(approval)).content[0]?.text).toContain("used already");
      expect(s.recorder.calls).toEqual([]);
    }
  });

  it("refuses an approval that ends while SAP is being read, and gives none back", async () => {
    await start();
    const approval = await approve();
    s.recorder.respondWith((request) => {
      later(3600);
      return sap(request);
    });
    const answer = await apply(approval);
    expect(codeOf(answer)).toBe("APPROVAL_INVALID");
    expect(answer.content[0]?.text).toContain("has expired");
    expect(changes()).toEqual([]);
  });

  it("lets one of two calls at the same time have the approval", async () => {
    await start();
    const approval = await approve();
    const answers = await Promise.all([apply(approval), apply(approval), apply(approval)]);
    expect(answers.map(codeOf).sort()).toEqual(["APPROVAL_INVALID", "APPROVAL_INVALID", undefined]);
    expect(changes()).toHaveLength(1);
  });

  it("changes nothing when SAP has changed since the plan", async () => {
    await start();
    const approval = await approve();
    version = "1.0.1";
    const answer = await apply(approval);
    expect(codeOf(answer)).toBe("PLAN_STALE");
    expect(answer.structuredContent).toMatchObject({ retryable: false });
    expect(changes()).toEqual([]);
    version = undefined;
    expect((await apply(approval)).isError).toBe(true);
    expect(changes()).toEqual([]);
    // It is still for the state that it was given for.
    version = "1.0.0";
    expect((await apply(approval)).isError).not.toBe(true);
    expect(changes()).toHaveLength(1);
  });

  it("gives the approval back when the change never started", async () => {
    await start();
    const approval = await approve();
    // SAP doesn't say what is there now.
    s.recorder.respondWith(() => Response.json({}, { status: 403 }));
    expect(codeOf(await apply(approval))).toBe("UPSTREAM_FORBIDDEN");
    s.recorder.respondWith(sap);
    // The change can't be recorded.
    s.output.failure = new Error("disk full");
    expect(codeOf(await apply(approval))).toBe("AUDIT_UNAVAILABLE");
    expect(changes()).toEqual([]);
    s.output.failure = undefined;
    expect((await apply(approval)).isError).not.toBe(true);
    expect(changes()).toHaveLength(1);
  });

  it("lets a person approve what they asked for through their own client", async () => {
    // The token proves that access was delegated, so the subject is a person.
    const extra = { application: "desk", subject: PERSON, actedFor: PERSON, programIds: ["desk"] };
    await start({ auth: { clientId: "desk", extra } });
    expect((await apply(await approve({ client_id: "desk" }))).isError).not.toBe(true);
    expect(changes()).toHaveLength(1);
  });

  it("takes no approval from a caller whose token names no client", async () => {
    for (const extra of [{ subject: "agent-object" }, { application: undefined, programIds: [] }, undefined]) {
      await start({ auth: { clientId: AGENT, extra } });
      expect(codeOf(await apply(await approve()))).toBe("APPROVAL_INVALID");
      expect(s.recorder.calls).toEqual([]);
      await s.close();
    }
  });

  it("changes nothing while the issuer's keys can't be had, and goes on reading", async () => {
    const nowhere = "http://127.0.0.1:9/keys";
    await start({ env: { MCP_APPROVAL_JWKS_URI: nowhere } });
    const answer = await apply(await approve());
    expect(codeOf(answer)).toBe("APPROVAL_INVALID");
    expect(answer.content[0]?.text).toContain("can't be fetched");
    expect(s.recorder.calls).toEqual([]);
    expect(s.log).toContainEqual(expect.objectContaining({ event: "approval.keys", state: "unavailable" }));
    expect((await s.call(TOOL, { action: "get", packageId: "acme" })).isError).not.toBe(true);
  });

  it("checks scopes first: an approval gives nobody a right", async () => {
    await start({
      auth: { ...agent, scopes: ["sap.read"] },
      server: { enforceScopes: true, grantedScopes: ["sap.read", "sap.destructive"] },
    });
    expect(codeOf(await apply(await approve()))).toBe("INSUFFICIENT_SCOPE");
    expect(s.recorder.calls).toEqual([]);
  });
});

describe("the gate", () => {
  it("gives the approval back when the tool refuses the call after all", async () => {
    const reservation = { use: vi.fn(), release: vi.fn() };
    const record = { mode: "grant", id: "a", digest: "b.c" } as const;
    const held = { record, reservation, expiresAt: Number.POSITIVE_INFINITY };
    const gate = new ApprovalGate({ mode: "grant", check: () => Promise.resolve(held) });
    const call = {
      definition: (await allTools()).find(({ name }) => name === "sap_em_manage_queue"),
      args: { action: "delete" },
      service: "event-mesh",
      client: { address: "https://em.example.test", withContext: () => ({}) },
      context: { signal: new AbortController().signal },
    } as unknown as ChangeCall;
    const { answer } = (await gate.decide({ call, request: undefined })) as EndedByGate;
    expect(codeOf(answer as Parameters<typeof codeOf>[0])).toBe("INVALID_REQUEST");
    expect(reservation.release).toHaveBeenCalledOnce();
    expect(reservation.use).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Every change, and the start
// ---------------------------------------------------------------------------

describe("every change of every tool", () => {
  let definitions: Awaited<ReturnType<typeof allTools>>;
  let changing: string[];
  beforeAll(async () => {
    definitions = await allTools();
    changing = definitions.filter(({ changes: declared }) => declared).map(({ name }) => name);
  });

  /** Makes every change in every way, and gives the tools that got as far as an approval. */
  async function changeAll(check: (code: string | undefined, id: string) => void): Promise<string[]> {
    const { tools } = await s.client.listTools();
    const seen = new Set<string>();
    const generated = generateCases(tools as ListedTool[]);
    const cases: ConformanceCase[] = [...generated, ...MANUAL_CASES, ...EXTRA_CASES, ...CONTENT_CHANGES];
    for (const { id, tool, args, answer = empty } of cases) {
      const definition = definitions.find(({ name }) => name === tool);
      if (!definition || classifyAccess(definition.access, args) === "read") continue;
      s.recorder.calls.splice(0);
      s.recorder.respondWith(answer);
      const code = codeOf(await s.call(tool, args).catch(() => ({ content: [] })));
      check(code, id);
      if (code?.startsWith("APPROVAL_")) seen.add(tool);
    }
    return [...seen].sort();
  }
  /** An artifact without content, and nothing else. */
  const content = zipOf([{ path: "META-INF/MANIFEST.MF", content: "Bundle-Version: 1.0.0" }]);
  const empty = ({ url }: { url: URL }) =>
    url.pathname.endsWith("/$value") ? new Response(Uint8Array.from(content)) : undefined;
  const unlimited = {
    ...CONFIRM,
    MCP_MAX_CONCURRENT_TOOL_CALLS: "0",
    SAP_RATE_LIMIT_PER_MINUTE: "0",
    MCP_ALLOW_CONTENT_WRITES: "true",
    MCP_WRITE_PACKAGES: "acme",
  };

  it("sends nothing at all without an approval", { timeout: 60_000 }, async () => {
    await connect({ env: unlimited });
    const seen = await changeAll((_code, id) => expect(s.recorder.calls, id).toEqual([]));
    expect(seen).toEqual([...changing].sort());
  });

  it("sends nothing but reads when the user says no", { timeout: 60_000 }, async () => {
    const seen: string[] = [];
    // SAP has a Partner Directory at the address of one edge location only, and nothing else there.
    for (const SAP_EIC_URL of ["https://eic.example.test", "https://eic.example.test/location/edge01"]) {
      await s?.close();
      await connect({ env: { ...unlimited, SAP_EIC_URL }, onQuestion: () => ({ action: "decline" }) });
      const refusals = new Set<string | undefined>();
      seen.push(
        ...(await changeAll((code, id) => {
          expect(changes(), id).toEqual([]);
          refusals.add(code);
        })),
      );
      // The tool itself refuses a call if an argument is missing, if SAP doesn't have it, or if the content isn't that of
      // the hash, which is made up here. An argument that doesn't fit its schema is refused without a code.
      const byTheTool = ["CONTENT_CHANGED", "INVALID_REQUEST", "NOT_AVAILABLE", undefined];
      expect([...refusals].sort()).toEqual(["APPROVAL_DECLINED", ...byTheTool]);
    }
    expect([...new Set(seen)].sort()).toEqual([...changing].sort());
  });
});

describe("a deployment starts only if it can check the approvals that it asks for", () => {
  const config = (env: Record<string, string>) => parseEnvConfig({ ...AUDIT_ENV, ...env });
  const http = { transport: "streamable-http" } as const;
  const GRANT = { MCP_APPROVAL: "grant", MCP_APPROVAL_ISSUER: "https://approvals.example.test" };

  it.each([
    [{ MCP_APPROVAL: "yes" }, "MCP_APPROVAL is off, confirm or grant"],
    [{ MCP_APPROVAL: "grant" }, "MCP_APPROVAL=grant needs MCP_APPROVAL_ISSUER"],
    [{ ...GRANT, MCP_APPROVAL_ISSUER: "http://approvals.example.test" }, "MCP_APPROVAL_ISSUER must use https://"],
    [{ MCP_APPROVAL_ISSUER: "https://approvals.example.test" }, "MCP_APPROVAL isn't set"],
    [{ MCP_STATE_KEY: STATE_KEY }, "MCP_APPROVAL isn't set"],
    [{ MCP_APPROVAL: "confirm", MCP_STATE_KEY: "too short" }, "MCP_STATE_KEY takes 32 bytes or more"],
    [{ MCP_APPROVAL: "confirm", MCP_STATE_KEY: STATE_KEY, MCP_STATE_KEY_FILE: "/key" }, "not both"],
    [{ MCP_APPROVAL: "confirm", MCP_STATE_KEY_FILE: "key" }, "absolute path"],
  ])("not with %j", (env, message) => {
    expect(() => config(env)).toThrow(message);
  });

  it("not without a name for the tenant", () => {
    const env = { ...AUDIT_ENV, SAP_CPI_URL: undefined, MCP_TENANT: undefined, MCP_AUDIT_OUTPUT: undefined };
    expect(() => parseEnvConfig({ ...env, MCP_APPROVAL: "confirm" })).toThrow("MCP_APPROVAL needs MCP_TENANT");
    expect(() => parseEnvConfig(env)).not.toThrow();
  });

  it("not with grant where nobody signs in", () => {
    expect(() => createRuntime(config(GRANT))).toThrow("MCP_AUTH_ISSUER");
    expect(() => createRuntime(config(GRANT), { inbound: http })).toThrow("MCP_AUTH_ISSUER");
  });

  it("not with confirm over HTTP without a key that every replica has", () => {
    expect(() => createRuntime(config({ MCP_APPROVAL: "confirm" }), { inbound: http })).toThrow("MCP_STATE_KEY");
    expect(createRuntime(config({ MCP_APPROVAL: "confirm" })).approval).toBeDefined();
  });

  it("and no server without the check", () => {
    expect(() => buildToolPolicy(config({ MCP_APPROVAL: "confirm", MCP_STATE_KEY: STATE_KEY }))).toThrow(
      "MCP_APPROVAL",
    );
    expect(buildToolPolicy(config({})).approval).toBeUndefined();
    expect(createRuntime(config({})).approval).toBeUndefined();
  });
});

describe("the words of others in the question", () => {
  it("stay in quotes, on one line and short", () => {
    expect(quoted('a"\nTool: x')).toBe(String.raw`"a\"\nTool: x"`);
    expect(quoted("a\u202eb\u2028c\u200bd")).toBe(String.raw`"a\u{202e}b\u{2028}c\u{200b}d"`);
    // Letters and spaces that look like nothing.
    expect(quoted("a\u3164b\u2800c\u00a0d\u3000e f")).toBe(String.raw`"a\u{3164}b\u{2800}c\u{a0}d\u{3000}e f"`);
    const symbols = [0x1d159, 0x13441, 0x13442, 0x16fe4];
    expect(quoted(String.fromCodePoint(...symbols))).toBe(
      `"${symbols.map((symbol) => `\\u{${symbol.toString(16)}}`).join("")}"`,
    );
    expect(quoted("x".repeat(1000))).toBe(`"${"x".repeat(300)}" and 700 more characters`);
    // A long object becomes one string, so that no quotation stays open.
    const long = quoted({ text: `"${"y".repeat(400)}`, other: 1 });
    expect(long).toMatch(/^"\{\\"text\\":\\"\\\\\\"y+" and \d+ more characters$/);
    expect(quoted([1, true, null])).toBe("[1,true,null]");
  });
});
