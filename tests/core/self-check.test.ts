/**
 * tests/core/self-check.test.ts
 *
 * The report of `--check` (src/check.ts) for deployments that work, lack a role, name a wrong address
 * or are set unsafely. SAP is a stubbed fetch; tests/integration/self-check.test.ts runs the command.
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { check, formatReport, type CheckItem, type CheckOptions, type CheckReport } from "../../src/check.js";
import { DOMAIN_MANIFEST } from "../../src/core/domains.js";
import type { LogFields, Logger } from "../../src/core/logger.js";
import type { SapPermission } from "../../src/core/permissions.js";
import { loadDomainModule } from "../../src/core/registry.js";
import { CHARACTERIZATION_ENV } from "../characterization/harness.js";
import { startTestIssuer, type TestIssuer } from "../support/oidc-issuer.js";

type Env = Record<string, string>;
type Answer = (url: URL) => Response | undefined;

const CPI: Env = {
  SAP_CPI_URL: "https://acme.it-cpi001.cfapps.eu10.hana.example.test",
  SAP_CPI_TOKEN_URL: "https://acme.authentication.eu10.hana.example.test/oauth/token",
  SAP_CPI_CLIENT_ID: "sb-acme-client",
  SAP_CPI_CLIENT_SECRET: "acme-secret-value",
  SAP_RETRY_MAX_ATTEMPTS: "1",
};
/** SAP's own words, which the report must not repeat. */
const SAP_TEXT = "Access denied for sb-acme-client on tenant globex";

const refuse = (status: number) => Response.json({ error: { message: { value: SAP_TEXT } } }, { status });
/** Answers `status` for the paths that match and the usual empty list for all others. */
const only =
  (path: RegExp, answer: () => Response): Answer =>
  (url) =>
    path.test(url.pathname) ? answer() : undefined;

/** The check of the services. How clients reach the server has its own tests, which ask for it. */
async function run(env: Env, answer: Answer = () => undefined, options: CheckOptions = { servicesOnly: true }) {
  const requests: string[] = [];
  const authorized: boolean[] = [];
  const logged: LogFields[] = [];
  const log = (_event: string, fields?: LogFields) => void logged.push(fields ?? {});
  const logger: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: log,
    error: log,
    child: () => logger,
    isEnabled: () => true,
  };
  const report = await check(env, {
    logger,
    fetch: (input, init) => {
      const url = new URL(String(input));
      requests.push(`${init?.method ?? "GET"} ${url.pathname}`);
      authorized.push(new Headers(init?.headers).has("authorization"));
      const token = url.pathname.endsWith("/oauth/token") && Response.json({ access_token: "stub-token" });
      return Promise.resolve(answer(url) ?? (token || Response.json({ d: { results: [] } })));
    },
    ...options,
  });
  // Whatever happened: no address, no credential and none of SAP's words.
  const text = JSON.stringify(report);
  const names = /^SAP_\w+_(URL|CLIENT_ID|SECRET)$|^MCP_AUTH_/;
  const configured = Object.entries(env).filter(([name, value]) => names.test(name) && value !== "");
  for (const [name, value] of configured) expect(text, name).not.toContain(value);
  for (const word of ["sb-acme-client", "globex", "example.test", "stub-token"]) expect(text).not.toContain(word);
  return { report, requests, authorized, logged };
}

const names = (items: readonly CheckItem[]) => items.map(({ permission }) => permission);
/** Those that a read shows. A role that other tools need anyway isn't asked for again where it is optional. */
const readable = (permissions: readonly SapPermission[]) =>
  permissions.filter(
    ({ name, probe, optional }) =>
      probe && !(optional && permissions.some((other) => other.name === name && other.probe && !other.optional)),
  );
const cpiReads = async () => readable((await loadDomainModule(DOMAIN_MANIFEST[0])).permissions);

describe("a deployment that works", () => {
  it("is ok, with every permission that a read shows, and names the others", async () => {
    const { report, requests } = await run(CHARACTERIZATION_ENV);
    const modules = await Promise.all(DOMAIN_MANIFEST.map((entry) => loadDomainModule(entry)));
    const permissions = modules.flatMap((module) => module.permissions);
    expect(report).toMatchObject({ ok: true, failed: [], missingRoles: [], notOnTenant: [] });
    expect(names(report.works)).toEqual(readable(permissions).map(({ name }) => name));
    const unseen = permissions.filter(({ probe }) => !probe).map(({ name }) => name);
    // Only the tool that changes content needs this one, and it isn't offered here.
    const needed = unseen.filter((name) => name !== "WorkspacePackagesConfigure");
    expect(names(report.notChecked)).toEqual([undefined, ...needed]);
    expect(report.notChecked[0]).toMatchObject({ service: "Export", tools: { sap_export_get: "all" } });
    expect(new Date(report.checkedAt).getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(report.version).toMatch(/^\d+\.\d+\.\d+/);

    // One token per OAuth service, one read per permission, no change and no content.
    const [tokens, reads] = [
      requests.filter((r) => r.startsWith("POST ")),
      requests.filter((r) => r.startsWith("GET ")),
    ];
    expect(tokens.every((request) => request.endsWith("/oauth/token"))).toBe(true);
    expect([tokens.length, reads.length]).toEqual([5, report.works.length]);
    expect(tokens.length + reads.length).toBe(requests.length);
    expect(reads.join()).not.toMatch(/\$value|consumption/);
  });

  it("is asked only for what it offers", async () => {
    const readOnly = (await run({ ...CPI, MCP_TOOL_PROFILE: "read-only" })).report;
    // SAP names no role for the status of a deployment, so nobody can say that this one is needed. A validation needs it.
    expect(readOnly.notChecked).toMatchObject([
      {
        permission: "WorkspaceArtifactsDeploy",
        tools: { sap_cpi_manage_designtime_artifact: ["deploy_status"], sap_cpi_check_artifact: ["validate"] },
      },
    ]);
    expect(names((await run(CPI)).report.notChecked)).toEqual([
      "WorkspacePackagesEdit",
      "WorkspaceArtifactsDeploy",
      "MonitoringArtifactsDeploy",
      "QueuesRetry",
      "DataStoresAndQueuesDelete",
    ]);
    const edge = { SAP_EIC_URL: "https://edge.example.test", MCP_TOOL_PROFILE: "read-only" };
    expect(names((await run(edge)).report.notChecked)).toEqual([]);
    const withContent = (await run({ ...edge, MCP_ALLOW_PAYLOAD_ACCESS: "true" })).report.notChecked;
    expect(names(withContent)).toEqual(["MessagePayloadsRead"]);
    expect(withContent[0]?.tools).toEqual({
      sap_eic_manage_message_store: ["get_entry_payload", "get_attachment_payload"],
      sap_eic_manage_messaging_queues: ["get_message_payload"],
    });
  });

  it("with a list of tools: is asked only for what those need", async () => {
    const list = "sap_cpi_get_process_health,sap_cpi_manage_package:get";
    const { report } = await run({ ...CPI, MCP_ALLOWED_TOOLS: list, MCP_ENABLE_EXPORT_TOOL: "true" });
    expect(report).toMatchObject({ ok: true, failed: [], notChecked: [] });
    const needed = report.works.map(({ permission, tools }) => [permission, Object.keys(tools ?? {})]);
    expect(needed).toEqual([
      ["MonitoringDataRead", ["sap_cpi_get_process_health"]],
      ["ExternalLoggingActivationRead", ["sap_cpi_get_process_health"]],
      ["WorkspacePackagesRead", ["sap_cpi_manage_package"]],
    ]);
    expect(report.works[2]?.tools).toEqual({ sap_cpi_manage_package: ["get"] });
  });

  it("is asked for the role of a tool for content only where that is switched on", async () => {
    const env = { ...CPI, MCP_ALLOWED_TOOLS: "sap_cpi_read_artifact_content" };
    expect(names((await run(env)).report.works)).toEqual([]);
    expect((await run({ ...env, MCP_ALLOW_CONTENT_READS: "true" })).report.works).toMatchObject([
      { permission: "WorkspacePackagesRead", tools: { sap_cpi_read_artifact_content: "all" } },
    ]);
  });

  it("needs more roles to change content, which no read can show", async () => {
    const report = async (tools: string) => {
      const writes = { MCP_ALLOW_CONTENT_WRITES: "true", MCP_WRITE_PACKAGES: "acme", MCP_LANDSCAPE: "dev" };
      return (await run({ ...CPI, ...writes, MCP_ALLOWED_TOOLS: tools })).report;
    };
    const tool = "sap_cpi_change_artifact_content";
    const all = await report(tool);
    expect(all.works).toMatchObject([{ permission: "WorkspacePackagesRead", tools: { [tool]: "all" } }]);
    expect(names(all.notChecked)).toEqual(["WorkspacePackagesEdit", "WorkspacePackagesConfigure"]);
    expect(names((await report(`${tool}:set_parameter`)).notChecked)).toEqual(["WorkspacePackagesConfigure"]);
    expect(names((await report(`${tool}:add_resource`)).notChecked)).toEqual(["WorkspacePackagesEdit"]);
  });

  it("asks for nothing on behalf of a tool that isn't turned on, and says so if the list names it", async () => {
    const list = "sap_cpi_list_ended_messages";
    const off = (await run({ ...CPI, MCP_ALLOWED_TOOLS: list })).report;
    const reason = "MCP_ALLOWED_TOOLS names it, but it isn't there without MCP_ENABLE_MESSAGE_LIST=true.";
    const notThere = { service: "Cloud Integration", tools: { [list]: "all" }, reason };
    expect(off).toMatchObject({ ok: true, works: [], notChecked: [notThere] });
    const on = (await run({ ...CPI, MCP_ALLOWED_TOOLS: list, MCP_ENABLE_MESSAGE_LIST: "true" })).report;
    expect(on).toMatchObject({ ok: true, notChecked: [] });
    expect(names(on.works)).toEqual(["MonitoringDataRead", "ExternalLoggingActivationRead"]);
    // Without a list nobody has asked for it.
    const { works, notChecked } = (await run(CPI)).report;
    expect(JSON.stringify([works, notChecked])).not.toContain(list);
  });

  it("names the roles that a plan needs, also where only another deployment makes the change", async () => {
    const MCP_ALLOWED_TOOLS = "sap_plan_change,sap_cpi_manage_designtime_artifact:deploy";
    const refuse = only(/MessageProcessingLogs$/, () => Response.json({}, { status: 403 }));
    const { report } = await run({ ...CPI, MCP_ALLOWED_TOOLS, MCP_TOOL_PROFILE: "read-only" }, refuse);
    const tools = { sap_plan_change: ["sap_cpi_manage_designtime_artifact"] };
    expect(report).toMatchObject({
      ok: false,
      missingRoles: [{ permission: "MonitoringDataRead", tools }],
      works: [{ permission: "WorkspacePackagesRead", tools }],
      notChecked: [],
    });
  });

  it("can deploy without the role for reading what it deploys, which is optional then", async () => {
    const env = { ...CPI, MCP_ALLOWED_TOOLS: "sap_cpi_manage_designtime_artifact:deploy" };
    const role = {
      permission: "WorkspacePackagesRead",
      optional: true,
      tools: { sap_cpi_manage_designtime_artifact: ["deploy"] },
    };
    // Without sap_plan_change nobody reads what runs, so no other role is asked for.
    expect((await run(env)).report).toMatchObject({ ok: true, works: [role], missingRoles: [] });
    const answers = (status: number) => only(/IntegrationPackages$/, () => Response.json({}, { status }));
    expect((await run(env, answers(403))).report).toMatchObject({ ok: true, works: [], missingRoles: [role] });
    // An error of SAP doesn't say that anything is missing, and nothing would work better without the check.
    const { report, logged } = await run(env, answers(500));
    const reason = "SAP answered with an error; its text is in the log on stderr. The tools work without it.";
    expect(report).toMatchObject({ ok: true, works: [], failed: [] });
    expect(report.notChecked).toContainEqual(expect.objectContaining({ ...role, reason }));
    expect(logged).toContainEqual(expect.objectContaining({ code: "UPSTREAM_ERROR", permission: role.permission }));
    // This one says that the service key or the address is wrong.
    for (const status of [401, 404]) {
      expect((await run(env, answers(status))).report).toMatchObject({ ok: false, failed: [role] });
    }
  });

  it("is asked once for a role that is optional for one tool and needed by another", async () => {
    const MCP_ALLOWED_TOOLS = "sap_cpi_manage_package:get,sap_cpi_manage_designtime_artifact:deploy";
    const reads = (requests: readonly string[]) => requests.filter((request) => /IntegrationPackages\b/.test(request));
    const { report, requests } = await run({ ...CPI, MCP_ALLOWED_TOOLS });
    expect(report.works).toMatchObject([
      { permission: "WorkspacePackagesRead", tools: { sap_cpi_manage_package: ["get"] } },
    ]);
    expect(reads(requests)).toHaveLength(1);
    // Nothing of that kind is said twice when nobody has asked, either.
    const refuse = only(/\/oauth\/token$/, () => Response.json({}, { status: 401 }));
    const failed = (await run({ ...CPI, MCP_ALLOWED_TOOLS }, refuse)).report;
    expect(names(failed.notChecked)).toEqual(["WorkspacePackagesRead", "WorkspaceArtifactsDeploy"]);
  });

  it("isn't ok when SAP refuses the credentials, also for something optional", async () => {
    const refused = only(/ExternalLogging/, () => Response.json({}, { status: 401 }));
    const { report } = await run(CPI, refused);
    expect(report).toMatchObject({ ok: false, failed: [{ permission: "ExternalLoggingActivationRead" }] });
  });

  it("stays ok when only something optional fails", async () => {
    const unavailable = only(/ExternalLogging/, () => Response.json({}, { status: 503 }));
    const { report } = await run(CPI, unavailable);
    expect(report).toMatchObject({ ok: true, failed: [] });
    expect(report.notChecked).toContainEqual(
      expect.objectContaining({
        permission: "ExternalLoggingActivationRead",
        reason: "SAP is overloaded or down. Check again later. The tools work without it.",
      }),
    );
  });

  it("may answer with a list that is too long for this server", async () => {
    const long = () => Response.json({ d: { results: ["x".repeat(4_000)] } });
    const { report } = await run({ ...CPI, SAP_MAX_RESPONSE_BYTES: "1024" }, only(/DataStores$/, long));
    expect(report.ok).toBe(true);
    expect(names(report.works)).toContain("DataStoresAndQueuesRead");
  });
});

describe("a service key", () => {
  it("without a role: names it and the tools that need it", async () => {
    const { report } = await run(
      CPI,
      only(/\/(DataStores|Variables)$/, () => refuse(403)),
    );
    expect(report.ok).toBe(false);
    expect(report.failed).toEqual([]);
    expect(names(report.missingRoles)).toEqual(["DataStoresAndQueuesRead", "DataStorePayloadsRead"]);
    expect(report.missingRoles[1]).toEqual({
      service: "Cloud Integration",
      permission: "DataStorePayloadsRead",
      opens: "variables",
      tools: {
        sap_cpi_query_entities: ["Variables"],
        sap_cpi_get_entity: ["Variables"],
        sap_cpi_manage_data_store: ["variable"],
      },
    });
  });

  it("without a role that the tools can do without: stays ok", async () => {
    const { report } = await run(
      CPI,
      only(/ExternalLogging/, () => refuse(403)),
    );
    expect(report.ok).toBe(true);
    expect(report.missingRoles).toMatchObject([{ permission: "ExternalLoggingActivationRead", optional: true }]);
  });

  it.each([
    [
      "the token server",
      /\/oauth\/token$/,
      "No access token. Check SAP_CPI_TOKEN_URL, SAP_CPI_CLIENT_ID, SAP_CPI_CLIENT_SECRET.",
    ],
    [
      "the API",
      /\/api\/v1\//,
      "SAP refused the credentials. Check that SAP_CPI_TOKEN_URL, SAP_CPI_CLIENT_ID, SAP_CPI_CLIENT_SECRET belong to this service.",
    ],
  ])("that %s refuses: names the settings and asks nothing else", async (_where, path, reason) => {
    const { report, requests, logged } = await run(
      CPI,
      only(path, () => refuse(401)),
    );
    expect(report).toMatchObject({ ok: false, works: [], failed: [{ code: "UPSTREAM_UNAUTHORIZED", reason }] });
    // The client asks for a second token before it gives up on the API.
    expect(requests.filter((request) => request.startsWith("GET ")).length).toBeLessThanOrEqual(2);
    const read = await cpiReads();
    const left = report.notChecked.filter((item) => item.reason === "Not asked, because the service failed.");
    expect(left).toHaveLength(path.test("/oauth/token") ? read.length : read.length - 1);
    // What the report leaves out is in the log.
    expect(logged).toContainEqual(
      expect.objectContaining({ domain: "cloud-integration", code: "UPSTREAM_UNAUTHORIZED" }),
    );
  });

  it("with a part missing: names the part and sends nothing", async () => {
    const { SAP_CPI_TOKEN_URL: _unset, ...rest } = CPI;
    const { report, requests } = await run({ ...rest, SAP_CPI_CLIENT_SECRET: "" });
    expect(requests).toEqual([]);
    expect(report.failed).toEqual([
      {
        service: "Cloud Integration",
        reason: "Requests carry no credentials. Not set: SAP_CPI_TOKEN_URL, SAP_CPI_CLIENT_SECRET.",
      },
    ]);
  });

  it("that isn't set at all: fine where something else authenticates, named where SAP refuses", async () => {
    const env = { SAP_OC_URL: "https://connectors.example.test" };
    const behindProxy = await run(env);
    expect([behindProxy.report.ok, behindProxy.authorized]).toEqual([true, [false]]);
    const { report } = await run(env, () => refuse(401));
    expect(report.failed).toMatchObject([
      { reason: "SAP refused the request, and no credentials are set: SAP_OC_USER_SECRET, SAP_OC_ORG_SECRET." },
    ]);
  });
});

describe("a tenant", () => {
  it.each([404, 501])("that has no log files (%i): says so and stays ok", async (status) => {
    const { report } = await run(
      CPI,
      only(/LogFiles$/, () => refuse(status)),
    );
    expect(report.ok).toBe(true);
    expect(report.notOnTenant).toEqual([
      {
        service: "Cloud Integration",
        permission: "MonitoringDataRead",
        opens: "HTTP access log",
        tools: { sap_cpi_get_inbound_access_log: "all" },
      },
    ]);
    expect(report.works).toHaveLength((await cpiReads()).length - 1);
  });

  it("in Neo isn't asked for what SAP offers on Cloud Foundry only", async () => {
    const env = { ...CPI, SAP_CPI_URL: "https://acme-tmn.hci.eu1.hana.ondemand.com" };
    const { report, requests } = await run(env);
    expect(report.notOnTenant).toMatchObject([{ permission: "ExternalLoggingActivationRead" }]);
    expect(requests.join()).not.toContain("ExternalLogging");
    expect(report.ok).toBe(true);
  });
});

describe("an address", () => {
  const page = () => new Response("<!DOCTYPE html><html><title>Log On</title></html>", { status: 200 });
  const unreachable = () => {
    throw new TypeError("fetch failed");
  };

  it("where SAP has nothing: every read fails, and none counts as missing on the tenant", async () => {
    const { report } = await run(
      CPI,
      only(/\/api\/v1\//, () => refuse(404)),
    );
    expect(report.ok).toBe(false);
    expect(new Set(report.failed.map(({ reason }) => reason))).toEqual(
      new Set(["SAP has nothing at this address. Check SAP_CPI_URL."]),
    );
    expect(report).toMatchObject({ works: [], notOnTenant: [] });
    expect(report.failed).toHaveLength((await cpiReads()).length);
  });

  it.each([
    ["of a web page", page, "UPSTREAM_INVALID_RESPONSE", "The answer isn't one of this API. Check SAP_CPI_URL."],
    [
      "that can't be reached",
      unreachable,
      "UPSTREAM_NETWORK_ERROR",
      "The host can't be reached. Check SAP_CPI_URL and the network.",
    ],
    ["that is overloaded", () => refuse(503), "UPSTREAM_UNAVAILABLE", "SAP is overloaded or down. Check again later."],
  ])("%s: is asked once", async (_what, answer, code, reason) => {
    const { report, requests } = await run(CPI, only(/\/api\/v1\//, answer));
    expect(report.failed).toEqual([expect.objectContaining({ code, reason })]);
    expect(requests.filter((request) => request.startsWith("GET "))).toHaveLength(1);
  });

  it("that answers in general: one failing resource doesn't end the check", async () => {
    const { report } = await run(CPI, only(/LogFiles$/, unreachable));
    expect(report.failed).toMatchObject([{ opens: "HTTP access log", code: "UPSTREAM_NETWORK_ERROR" }]);
    expect(report.works).toHaveLength((await cpiReads()).length - 1);
    const broken = (
      await run(
        CPI,
        only(/IntegrationPackages$/, () => refuse(500)),
      )
    ).report;
    expect(broken.failed).toMatchObject([
      { permission: "WorkspacePackagesRead", reason: "SAP answered with an error; its text is in the log on stderr." },
    ]);
  });
});

describe("the settings", () => {
  const reasons = ({ failed }: CheckReport) => failed.map(({ service, reason }) => `${service}: ${reason}`);

  it("that can't be read are listed one by one, without their values", async () => {
    const { report, requests } = await run({ ...CPI, SAP_CPI_URL: "http://plain.globex.test", LOG_LEVEL: "loud" });
    expect(requests).toEqual([]);
    expect(report.ok).toBe(false);
    expect(reasons(report)).toEqual([
      expect.stringMatching(/^Configuration: logLevel: /),
      expect.stringMatching(/^Configuration: cpi\.url: .*must use https/),
    ]);
  });

  it("that name the deployment are never repeated, right or wrong", async () => {
    const wrong = await run({ ...CPI, MCP_CUSTOMER: "Globex Ltd.", MCP_LANDSCAPE: "globex-live" });
    expect(reasons(wrong.report)).toEqual([
      expect.stringMatching(/^Configuration: deployment\.customer: MCP_CUSTOMER /),
      expect.stringMatching(/^Configuration: deployment\.landscape: /),
    ]);
    const right = await run({ ...CPI, MCP_CUSTOMER: "globex", MCP_TENANT: "globex-live", MCP_LANDSCAPE: "prod" });
    expect(right.report.ok).toBe(true);
    for (const { report } of [wrong, right]) expect(formatReport(report)).not.toMatch(/globex/i);
  });

  it("that name tools which don't exist are listed, and the services are checked all the same", async () => {
    const { report } = await run({ ...CPI, MCP_ALLOWED_TOOLS: "sap_cpi_get_entty,sap_cpi_get_entity" });
    expect(reasons(report)).toEqual(['Configuration: MCP_ALLOWED_TOOLS: "sap_cpi_get_entty" is not a tool']);
    expect(report.works.length).toBeGreaterThan(0);
  });

  it("that send audit records where this user can't write are named, without the path", async () => {
    const names = { MCP_CUSTOMER: "acme", MCP_TENANT: "acme-test" };
    const folder = mkdtempSync(join(tmpdir(), "self-check-"));
    try {
      // A directory is no file.
      const { report, logged } = await run({ ...CPI, ...names, MCP_AUDIT_OUTPUT: folder });
      expect(reasons(report)).toEqual([
        "Configuration: MCP_AUDIT_OUTPUT: this user can't write to that file, so the server doesn't start.",
      ]);
      expect(formatReport(report)).not.toContain("self-check-");
      expect(logged).toContainEqual({ setting: "MCP_AUDIT_OUTPUT", message: `${folder} is not a regular file` });

      const file = join(folder, "audit.ndjson");
      expect((await run({ ...CPI, ...names, MCP_AUDIT_OUTPUT: file })).report.ok).toBe(true);
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("without a service: nothing is offered", async () => {
    const { report } = await run({});
    expect(reasons(report)).toEqual([
      "Configuration: No SAP service is configured, so no tool is offered. Set a SAP_*_URL.",
    ]);
  });

  it("that reduce protection are listed and don't change the outcome", async () => {
    const { report } = await run({
      ...CPI,
      NODE_TLS_REJECT_UNAUTHORIZED: "0",
      MCP_REDACT_SECRETS: "false",
      MCP_ALLOW_PAYLOAD_ACCESS: "true",
      MCP_ALLOW_CONTENT_READS: "true",
      MCP_ENABLE_EXPORT_TOOL: "true",
      MCP_ENABLE_MESSAGE_LIST: "true",
      SAP_RATE_LIMIT_PER_MINUTE: "0",
      MCP_METRICS_PORT: "9464",
      MCP_METRICS_HOST: "0.0.0.0",
    });
    expect(report.ok).toBe(true);
    expect(report.unsafe.map((sentence) => sentence.split(/[= ]/)[0])).toEqual([
      "NODE_TLS_REJECT_UNAUTHORIZED",
      "MCP_REDACT_SECRETS",
      "MCP_ALLOW_PAYLOAD_ACCESS",
      "MCP_ALLOW_CONTENT_READS",
      "MCP_ENABLE_EXPORT_TOOL",
      "MCP_ENABLE_MESSAGE_LIST",
      "SAP_RATE_LIMIT_PER_MINUTE",
      "MCP_METRICS_HOST",
    ]);
    expect((await run({ ...CPI, MCP_METRICS_PORT: "9464" })).report.unsafe).toEqual([]);
  });

  describe("for the clients", () => {
    let issuer: TestIssuer;
    const audience = "https://mcp.example.test/mcp";
    beforeAll(async () => {
      issuer = await startTestIssuer({ audience });
    });
    afterAll(() => issuer.close());
    const auth = () => ({ MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: audience });
    const http = async (env: Env) => (await run({ ...CPI, ...env }, undefined, {})).report;

    it("need an issuer whose signing keys can be fetched", async () => {
      const fine = await http(auth());
      expect(fine).toMatchObject({ ok: true, unsafe: [] });
      expect(fine.works.at(-1)).toEqual({
        service: "Inbound authentication",
        opens: "signing keys of the token issuer",
      });

      const wrong = await http({ ...auth(), MCP_AUTH_JWKS_URI: `${issuer.issuer}/nowhere` });
      expect(wrong.ok).toBe(false);
      expect(reasons(wrong)).toEqual([
        "Inbound authentication: They can't be fetched, so every caller is refused. Check MCP_AUTH_ISSUER and MCP_AUTH_JWKS_URI.",
      ]);
    });

    it("with approvals, need the signing keys of their issuer as well", async () => {
      const names = { MCP_TENANT: "acme-test", MCP_CUSTOMER: "acme" };
      const grant = { ...auth(), ...names, MCP_APPROVAL: "grant", MCP_APPROVAL_ISSUER: issuer.issuer };
      const fine = await http(grant);
      expect(fine.ok).toBe(true);
      expect(fine.works.at(-1)).toEqual({ service: "Approvals", opens: "signing keys of the approval issuer" });
      expect(fine.unsafe).toEqual([expect.stringMatching(/^MCP_APPROVAL=grant without MCP_AUDIT_OUTPUT/)]);
      expect((await http({ ...grant, MCP_AUDIT_OUTPUT: "stderr" })).unsafe).toEqual([]);

      const wrong = await http({ ...grant, MCP_APPROVAL_JWKS_URI: `${issuer.issuer}/nowhere` });
      expect(reasons(wrong)).toEqual([
        "Approvals: They can't be fetched, so every change is refused. Check MCP_APPROVAL_ISSUER and MCP_APPROVAL_JWKS_URI.",
      ]);
    });

    it("with approvals that can't be checked are refused as at the start", async () => {
      const names = { MCP_TENANT: "acme-test" };
      const confirm = { ...names, MCP_APPROVAL: "confirm" };
      expect(reasons(await http({ ...auth(), ...confirm }))).toEqual([
        "Configuration: MCP_APPROVAL=confirm needs MCP_STATE_KEY or MCP_STATE_KEY_FILE",
      ]);
      const key = { MCP_STATE_KEY: "k".repeat(32) };
      expect((await http({ ...auth(), ...confirm, ...key })).ok).toBe(true);
      const grant = { ...names, MCP_APPROVAL: "grant", MCP_APPROVAL_ISSUER: issuer.issuer };
      expect(reasons(await http({ ...grant, MCP_ALLOW_UNAUTHENTICATED: "true" }))).toEqual([
        expect.stringMatching(/^Configuration: MCP_APPROVAL=grant needs MCP_AUTH_ISSUER/),
      ]);
      // Without the settings for clients that is said once, and the services are still checked.
      const open = await http(grant);
      expect(reasons(open)).toEqual([expect.stringMatching(/^Configuration: Refusing to start/)]);
      expect(open.works.length).toBeGreaterThan(0);
    });

    it("are refused as at the start, and the SAP services are checked all the same", async () => {
      const open = await http({});
      expect(reasons(open)).toEqual([expect.stringMatching(/^Configuration: Refusing to start .*MCP_AUTH_ISSUER/)]);
      expect(open.works).toHaveLength((await cpiReads()).length);
      expect(reasons(await http({ ...auth(), MCP_AUTH_AUDIENCE: "" }))).toEqual([
        "Configuration: audience: MCP_AUTH_AUDIENCE is required with MCP_AUTH_ISSUER",
        expect.stringMatching(/^Configuration: publicUrl: MCP_PUBLIC_URL is required/),
      ]);
    });

    it("that reduce protection are listed", async () => {
      const starts = async (env: Env) => (await http(env)).unsafe.map((sentence) => sentence.split(/[= ]/)[0]);
      expect(await starts({ MCP_ALLOW_UNAUTHENTICATED: "true", HOST: "0.0.0.0", MCP_TRUST_PROXY: "true" })).toEqual([
        "MCP_ALLOW_UNAUTHENTICATED",
        "MCP_ALLOWED_HOSTS",
        "MCP_TRUST_PROXY",
      ]);
      expect(await starts({ ...auth(), HOST: "0.0.0.0", MCP_ALLOWED_HOSTS: "mcp.example.test" })).toEqual([]);
    });
  });
});

it("prints valid JSON with each list of names on one line", async () => {
  const { report } = await run({ ...CPI, MCP_REDACT_SECRETS: "false", MCP_ALLOW_PAYLOAD_ACCESS: "true" });
  const text = formatReport(report);
  expect(JSON.parse(text)).toEqual(report);
  expect(text).toContain('"sap_cpi_manage_package": ["get", "list_artifacts"]');
  expect(report.unsafe).toHaveLength(2);
  for (const sentence of report.unsafe) expect(text).toContain(`\n    ${JSON.stringify(sentence)}`);
});
