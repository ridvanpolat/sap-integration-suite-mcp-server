/**
 * tests/integration/verify-tenant.test.ts
 *
 * The verification run (scripts/verify-tenant.ts) against a fictional tenant: it only reads, it calls
 * every read action, and no value of the tenant reaches the report.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { patternOf, shapeOf } from "../../scripts/verify/names.js";
import { mediaTypeOf, Recorder } from "../../scripts/verify/recorder.js";
import { verifyTenant } from "../../scripts/verify/run.js";
import { returnsPayload, type AccessSpec } from "../../src/core/access.js";
import { DOMAIN_MANIFEST } from "../../src/core/domains.js";
import type { FetchLike } from "../../src/core/http/transport.js";
import { loadDomainModule } from "../../src/core/registry.js";
import { startTestIssuer } from "../support/oidc-issuer.js";
import { startStubSap } from "../support/stub-sap.js";
import { zipOf } from "../support/zip.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const TOKEN_URL = "https://auth.acme.example/oauth/token";
const CPI_HOST = "cpi-acme.it-cpi018.cfapps.eu10-003.hana.ondemand.com";
/** Every value of the fictional tenant contains one of these. */
const VALUES = /acme|globex|4711|61636d65/i;

/** One entry with the keys of every list, so that each call finds an example. */
const ENTRY = {
  ...{ Id: "acme-id", ID: "acme-id", id: 4711, Name: "acme name", name: "acme-name", key: "acme-key", Pid: "acme-pid" },
  ...{ PackageId: "acme-package", Version: "1.0-acme", Alias: "acme-alias", Hexalias: "61636d65", User: "acme-user" },
  ...{ MessageGuid: "acme-guid", CorrelationId: "acme-correlation", ApplicationMessageId: "acme-order-4711" },
  ...{ DataStoreName: "acme-store", IntegrationFlow: "acme_orders", Type: "", VariableName: "acme-variable" },
  ...{ Agency: "acme", Scheme: "acme", Hexagency: "61636d65", Hexscheme: "61636d65", Hexid: "61636d65" },
  ...{ Sender: "acme-shop", Receiver: "acme-erp", ApplicationMessageType: "" },
  ...{ queueName: "acme-queue", jmsMessageId: "acme-jms", Value: "acme-value", Status: "FAILED" },
  // An hour ago, so that every list by time has it.
  LogEnd: `/Date(${Date.now() - 3_600_000})/`,
  CustomHeaderProperties: { results: [{ Name: "acme name", Value: "acme-value" }] },
  ...Object.fromEntries(
    ["proxyEndPoints", "targetEndPoints", "policies", "apiProxies", "apiProducts"].map((name) => [
      name,
      [{ name: "acme" }],
    ]),
  ),
  globexOrderNumber: "acme-order-4711",
};
/** SAP's way to ask for the messages with the custom header of ENTRY. */
const HEADER_OF_ENTRY = "'acme name' eq 'acme-value'";
const LOG_LINES = `10.0.0.1 - acme-user [19/Dec/2026:08:00:00 +0000] "GET /http/acme/orders?id=4711 HTTP/1.1" 401 12\n`;
const LOG_FILE = {
  Name: "http_access_04766fd_2026-12-19.log.gz",
  Application: "acme4711iflmap",
  LogFileType: "http",
  LastModified: "/Date(1767225600000)/",
  Size: String(LOG_LINES.length),
};

type Reply = (path: string) => Response | undefined;

/** Answers like SAP's six services; `reply` replaces the answer for a path. */
function tenant(reply: Reply = () => undefined) {
  const sent: string[] = [];
  let downloads = 0;
  const fetch: FetchLike = (input, init) => {
    const url = new URL(input);
    const at = decodeURIComponent(url.pathname);
    sent.push(`${init.method ?? "GET"} ${url.origin}${at}`);
    const one = /[)]$|\/(acme[^/]*|\d+)$/.test(at);
    const byHeader = url.searchParams.get("filterCustomHeaderProperties");
    const odata = (entry: object) => (one ? { d: entry } : { d: { results: [entry] } });
    const answer = (): Response => {
      if (input === TOKEN_URL) return Response.json({ access_token: "acme-token", expires_in: 3600 });
      if (byHeader !== null) {
        const fitting = byHeader === HEADER_OF_ENTRY ? [ENTRY] : [];
        const results = fitting.slice(Number(url.searchParams.get("$skip") ?? 0));
        return Response.json({ d: { results, __count: String(fitting.length) } });
      }
      if (at.endsWith("/$count")) return new Response("4711", { headers: { "content-type": "text/plain" } });
      if (/LogFiles\(.*\/\$value$/.test(at)) return new Response(gzipSync(LOG_LINES));
      if (/DesigntimeArtifacts\(.*\/\$value$/.test(at)) {
        const second = String(++downloads % 60).padStart(2, "0");
        const content = `#Thu Dec 24 08:00:${second} UTC 2026\nHost=erp.acme.example\n`;
        return new Response(new Uint8Array(zipOf([{ path: "src/main/resources/parameters.prop", content }])));
      }
      if (at.endsWith("/$value")) return new Response("acme failed", { headers: { "content-type": "text/plain" } });
      if (at.includes("/LogFiles")) return Response.json(odata(LOG_FILE));
      if (/^(cpi|apim|ia)/.test(url.host)) return Response.json(odata({ ...ENTRY, id: "acme-id", Log: ENTRY }));
      if (url.host.startsWith("eic")) return Response.json(one ? ENTRY : { value: [ENTRY] });
      return Response.json(one ? ENTRY : [ENTRY]);
    };
    return Promise.resolve(reply(at) ?? answer());
  };
  return { fetch, sent };
}

const CPI = {
  SAP_CPI_URL: `https://${CPI_HOST}`,
  SAP_CPI_TOKEN_URL: TOKEN_URL,
  SAP_CPI_CLIENT_ID: "acme-client",
  SAP_CPI_CLIENT_SECRET: "acme-secret",
  // The pace for SAP is no part of these tests.
  SAP_RATE_LIMIT_PER_MINUTE: "0",
};
const ALL_SERVICES: Record<string, string> = {
  ...CPI,
  SAP_OC_URL: "https://oc.acme.example",
  SAP_OC_USER_SECRET: "acme-user-secret",
  SAP_OC_ORG_SECRET: "acme-org-secret",
};
for (const service of ["APIM", "EM", "IA", "EIC"]) {
  ALL_SERVICES[`SAP_${service}_URL`] = `https://${service.toLowerCase()}.acme.example`;
  ALL_SERVICES[`SAP_${service}_TOKEN_URL`] = TOKEN_URL;
  ALL_SERVICES[`SAP_${service}_CLIENT_ID`] = "acme-client";
  ALL_SERVICES[`SAP_${service}_CLIENT_SECRET`] = "acme-secret";
}

/** The rows of the report as tool, call, outcome, HTTP status and result. */
const rowsOf = (report: string) =>
  report
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .map((line) => {
      const [tool = "", call = "", outcome = "", status = "", , result = ""] = line.slice(2, -2).split(" | ");
      return { tool: tool.replaceAll("`", ""), call, outcome, status: status.trim(), result };
    });

/** What a caller with read access and without payload access may do with a tool. */
function readActions(access: AccessSpec): string[] {
  if ("level" in access) return access.level === "read" ? [""] : [];
  if (!("field" in access)) return [];
  return Object.entries(access.actions)
    .filter(([action, level]) => level === "read" && !returnsPayload(access, { [access.field]: action }))
    .map(([action]) => action);
}

/** An integration flow that runs. */
const flow = (at: string) =>
  at.endsWith("/IntegrationRuntimeArtifacts")
    ? Response.json({ d: { results: [{ ...ENTRY, Type: "INTEGRATION_FLOW" }] } })
    : undefined;

describe("a run on a tenant that has everything", () => {
  const { fetch, sent } = tenant(flow);
  let report = "";
  beforeAll(async () => {
    report = await verifyTenant(ALL_SERVICES, { fetch });
  });

  it("sends nothing but reads and token requests", () => {
    expect(sent.length).toBeGreaterThan(250);
    expect(sent.filter((request) => !request.startsWith("GET ") && request !== `POST ${TOKEN_URL}`)).toEqual([]);
  });

  it("calls every read action and reads every resource", async () => {
    const rows = rowsOf(report);
    for (const entry of DOMAIN_MANIFEST) {
      const { tools, resources } = await loadDomainModule(entry);
      for (const { name, access } of tools) {
        for (const action of readActions(access)) {
          const called = rows.some(
            ({ tool, call }) => tool === name && call.split(" ").includes(action || call.split(" ")[0]!),
          );
          expect(called, `${name} ${action}`).toBe(true);
        }
      }
      for (const { uri } of resources) expect(rows.map(({ tool }) => tool)).toContain(uri);
    }
    const names = rows.map(({ tool, call }) => `${tool} ${call}`);
    expect(new Set(names).size).toBe(names.length);
  });

  it("finds an example for every call that SAP offers on Cloud Foundry", () => {
    const without = rowsOf(report).filter(({ outcome }) => outcome.startsWith("no example"));
    expect(without.map(({ tool, call }) => `${tool} ${call}`)).toEqual([
      "sap_cpi_get_entity CertificateUserMappings",
      // Its task ID comes from a deployment, and this run changes nothing.
      "sap_cpi_manage_designtime_artifact deploy_status",
      "sap_cpi_manage_security_material certificate_mappings get",
    ]);
    const outcomes = new Set(rowsOf(report).map(({ outcome }) => outcome));
    expect([...outcomes].sort()).toEqual(
      [
        "[NOT_AVAILABLE]",
        "no example on this tenant",
        "not run: returns payloads",
        "not run: sends a POST",
        "not run: shows files of artifacts",
        "ok",
      ].sort(),
    );
  });

  it("writes no value of the tenant", () => {
    expect(report).not.toMatch(VALUES);
    expect(report).not.toContain("cfapps");
    const packages = rowsOf(report).find(({ call }) => call === "IntegrationPackages");
    expect(packages?.result).toMatch(/^list: `Id`, .*, \d+ others$/);
    expect(report).toContain(
      "- Services: Cloud Integration (Cloud Foundry), API Management (not shown by its address)",
    );
  });

  it("describes SAP's log files by their pattern", () => {
    expect(report).toContain("- Values of `LogFileType`: `http` (1).");
    expect(report).toContain("- Names: `http_access_x_9999-99-99.log.gz` (1).");
    expect(report).toContain("- `Size` counts the bytes unpacked.");
    expect(report).toContain("- The access log tool reads 1 of 1 lines.");
    expect(report).toContain('`99.9.9.9 - a-a [99/x/9999:99:99:99 +9999] "GET /http/a/a?a=9999 HTTP/9.9" 999 99` (1)');
  });
});

describe("the calls that take a setting", () => {
  const outcomes = (report: string, tool: string) =>
    rowsOf(report).flatMap((row) => (row.tool === tool ? [`${row.call}: ${row.outcome}`] : []));

  it("are made with it, and still no value is in the report", async () => {
    const { fetch } = tenant((at) => {
      if (/DesigntimeArtifacts\(.*\/\$value$/.test(at)) {
        const files = ["acme.iflw", "acme.groovy"].map((name) => ({ path: name, content: "acme4711" }));
        return new Response(new Uint8Array(zipOf(files)));
      }
      // The first two are of kinds that not every tool takes: SAP has guidelines for flows and script collections only.
      const types = ["MESSAGE_QUEUE", "VALUE_MAPPING", "INTEGRATION_FLOW"];
      return at.endsWith("/IntegrationRuntimeArtifacts")
        ? Response.json({ d: { results: types.map((Type) => ({ ...ENTRY, Type })) } })
        : undefined;
    });
    const allowed = { ...CPI, MCP_ALLOW_CONTENT_READS: "true", MCP_ALLOW_PAYLOAD_ACCESS: "true" };
    const report = await verifyTenant(allowed, { fetch });
    expect(outcomes(report, "sap_cpi_read_artifact_content")).toEqual(["list: ok", "read: ok", "compare: ok"]);
    expect(outcomes(report, "sap_cpi_check_artifact")).toContain("guideline_results: ok");
    // SAP takes these two as a POST, which no setting allows here.
    const left = rowsOf(report).filter(({ outcome }) => outcome.startsWith("not run"));
    expect(left.map(({ call, outcome }) => `${call}: ${outcome}`)).toEqual([
      "validate: not run: sends a POST",
      "check_guidelines: not run: sends a POST",
    ]);
    expect(report).not.toMatch(VALUES);
  });
});

describe("the number in a list of messages", () => {
  it.each([
    ["4711", "Both give the same number."],
    ["1", "The list counts its own entries only."],
    ["12", "The list gives another number."],
    [undefined, "The list has no number."],
  ])("is compared with a count: %s of 4711", async (count, fact) => {
    const { fetch } = tenant((at) =>
      at.endsWith("/api/v1/MessageProcessingLogs")
        ? Response.json({ d: { results: [ENTRY], ...(count && { __count: count }) } })
        : undefined,
    );
    const report = await verifyTenant(CPI, { fetch });
    expect(report).toContain(`- ${fact}`);
    expect(report).not.toMatch(VALUES);
  });
});

it("asks the token issuer for nothing: the check is about SAP's services only", async () => {
  const audience = "https://mcp.example.test/mcp";
  const issuer = await startTestIssuer({ audience });
  try {
    const settings = { ...CPI, MCP_AUTH_ISSUER: issuer.issuer, MCP_AUTH_AUDIENCE: audience };
    const report = await verifyTenant(settings, { fetch: tenant().fetch });
    expect(report).toContain("- `--check`: works with `MonitoringDataRead`");
    expect(issuer.jwksFetches()).toBe(0);
  } finally {
    await issuer.close();
  }
});

describe("the filters for the messages of one interface", () => {
  /** A tenant that filters, or one that ignores the option for custom headers. */
  const factsOf = async (ignores: boolean) => {
    const { fetch } = tenant();
    const filtering: FetchLike = (input, init) => {
      const { pathname, searchParams } = new URL(input);
      const option = searchParams.get("filterCustomHeaderProperties");
      if (!pathname.endsWith("/MessageProcessingLogs") || option === null) return fetch(input, init);
      const found = ignores || option === HEADER_OF_ENTRY ? 4711 : 0;
      const results = found > 0 ? [ENTRY] : [];
      return Promise.resolve(Response.json({ d: { results, __count: String(found) } }));
    };
    const report = await verifyTenant(CPI, { fetch: filtering });
    expect(report).not.toMatch(VALUES);
    const [, facts = ""] = report.split("Does SAP filter messages by sender, receiver, type and custom header?");
    return facts
      .split("\n#")[0]!
      .replace(/ in \S+ s/g, "")
      .split("\n")
      .filter((line) => line.startsWith("- "));
  };

  it("are asked for one by one, and by a header value that no message has", async () => {
    const facts = await factsOf(false);
    expect(facts).toEqual([
      "- The latest messages: 200, messages: 1.",
      "- `Sender eq …`: 200, messages: 1, with this value: 1.",
      "- `Receiver eq …`: 200, messages: 1, with this value: 1.",
      "- `ApplicationMessageType`: none of them has one.",
      "- `filterCustomHeaderProperties`, one message: 200, messages: 1, their number: more.",
      "- With a value that no message has: 200, messages: 0, their number: as many. SAP ignores the option if it has messages or more.",
      "- With the first value and `$skip=1`: 200, messages: 1, their number: more.",
    ]);
    const ignored = await factsOf(true);
    expect(ignored[5]).toContain("messages: 1, their number: more.");
  });
});

describe("a list of messages by their end", () => {
  const second = Math.floor((Date.now() - 3_600_000) / 1000) * 1000;
  const answersOf = async (ends: readonly (number | null)[], more: object = {}) => {
    const results = ends.map((end) => ({ ...ENTRY, LogEnd: end === null ? null : `/Date(${end})/`, ...more }));
    const { fetch } = tenant((at) =>
      at.endsWith("/api/v1/MessageProcessingLogs") ? Response.json({ d: { results } }) : undefined,
    );
    const report = await verifyTenant(CPI, { fetch });
    expect(report).not.toMatch(VALUES);
    return report
      .split("\n")
      .filter((line) => /^- (?:Up to 1,000 messages|The same with|Messages that have)/.test(line));
  };

  it.each([
    ["in order", [0, 5, 5, 2000]],
    ["in order of their seconds only", [5, 0, 7, 2000]],
    ["not in order", [2000, 0, 0, 0]],
  ])("is %s", async (order, offsets) => {
    const [listed] = await answersOf(offsets.map((ms) => second + ms));
    expect(listed).toContain(` s, messages: 4, without an end: 0, ${order}, at most 3 in one second.`);
  });

  it("shows messages without an end, and whether their custom headers came with it", async () => {
    const [listed, expanded, statuses] = await answersOf([second, null]);
    expect(listed).toContain("messages: 2, without an end: 1, in order, at most 1 in one second.");
    expect(expanded).toMatch(/messages: 2, with a list of their properties: 2, properties: 2\.$/);
    expect(statuses).toContain("`COMPLETED` 1 of 2, `FAILED` 1 of 2");
    const deferred = { CustomHeaderProperties: { __deferred: { uri: "https://acme.example/x" } } };
    expect((await answersOf([second], deferred))[1]).toContain("with a list of their properties: 0, properties: 0.");
  });
});

describe("the content hash of a flow", () => {
  it("is compared between two downloads", async () => {
    const report = await verifyTenant(CPI, { fetch: tenant(flow).fetch });
    expect(report).toMatch(/- Flow 1: 200 in \S+ s, then 200 in \S+ s; another archive, the same hash\./);
  });

  it("shows what kind of file changed, and no name", async () => {
    let downloads = 0;
    const { fetch } = tenant((at) => {
      if (!/DesigntimeArtifacts\(.*\/\$value$/.test(at)) return flow(at);
      const entries = ["acme.iflw", "acme.secret"].map((path) => ({ path, content: String(++downloads) }));
      return new Response(new Uint8Array(zipOf(entries)));
    });
    const report = await verifyTenant(CPI, { fetch });
    expect(report).toContain("another hash; files that differ: `.iflw` (1), `another kind` (1).");
    expect(report).not.toMatch(VALUES);
  });
});

describe("the parameters of a flow", () => {
  it("are compared with those in its archive, and none is named", async () => {
    const file = [
      "#Sun Dec 22 13:40:35 UTC 2019",
      "host\\ name=https\\://acme.example.test",
      "old=acme-1",
      "empty=",
      "long = a\\",
      "  b\\u00e9",
    ].join("\n");
    const configured = {
      "host name": "https://acme.example.test",
      old: "acme-2",
      empty: null,
      long: "abé",
      new: "acme",
    };
    const { fetch } = tenant((at) => {
      if (at.endsWith("/IntegrationRuntimeArtifacts")) {
        return Response.json({ d: { results: [{ Id: "acme", Type: "INTEGRATION_FLOW", Version: "1.0.0" }] } });
      }
      if (at.endsWith("/Configurations")) {
        const results = Object.entries(configured).map(([ParameterKey, ParameterValue]) => ({
          ParameterKey,
          ParameterValue,
        }));
        return Response.json({ d: { results } });
      }
      if (!at.endsWith("/$value") || !at.includes("DesigntimeArtifacts(")) return undefined;
      return new Response(new Uint8Array(zipOf([{ path: "src/main/resources/parameters.prop", content: file }])));
    });
    const report = await verifyTenant(CPI, { fetch });
    expect(report).toContain(
      "- Parameters of up to 3 flows, in SAP's list and in the archive: `the same` (3), `another value there` (1), `not in the archive` (1).",
    );
    expect(report).not.toMatch(VALUES);
  });
});

describe("the versions of a flow", () => {
  /** Two flows: one runs its current version, the other an earlier one. */
  const versions = (earlier: (number: string) => Response, running = "1.0.4") =>
    tenant((at) => {
      if (at.endsWith("/IntegrationRuntimeArtifacts")) {
        const flows = { "acme-1": "1.0.5", "acme-2": running };
        const results = Object.entries(flows).map(([Id, Version]) => ({ Id, Type: "INTEGRATION_FLOW", Version }));
        return Response.json({ d: { results } });
      }
      const [, version, content] = /DesigntimeArtifacts\(Id='acme-\d',Version='(.+)'\)(\/\$value)?$/.exec(at) ?? [];
      if (!version) return undefined;
      if (content) return version === "active" ? archive("1.0.5") : earlier(version);
      return Response.json({
        d: { ...ENTRY, Version: at.includes("acme-2") && running !== "1.0.5" ? "Active" : "1.0.5" },
      });
    });
  const archive = (number: string) =>
    new Response(
      new Uint8Array(
        zipOf([{ path: "META-INF/MANIFEST.MF", content: `Bundle-Name: acme\nBundle-Version: ${number}\n` }]),
      ),
    );
  const BY_NUMBER = "- A version that runs, by its number: ";

  it.each([
    ["hands out", archive, "with other files than the current one. Its manifest names this number."],
    [
      "doesn't know",
      () => archive("1.0.5"),
      "with the same files as the current one. Its manifest names another number.",
    ],
    ["refuses", () => new Response("acme says no", { status: 404 }), /404 UPSTREAM_NOT_FOUND in \S+ s\.$/m],
  ])("are named as SAP names them, and SAP %s an earlier one", async (_what, earlier, said) => {
    const report = await verifyTenant(CPI, { fetch: versions(earlier).fetch });
    expect(report).toContain("- The current version of a saved flow, as SAP names it: `1.2.3` (1), `Active` (1).");
    expect(report.slice(report.indexOf(BY_NUMBER)).split("\n")[0]).toEqual(expect.stringMatching(said));
    expect(report).not.toMatch(VALUES);
  });

  it("need a flow that runs an earlier one", async () => {
    const report = await verifyTenant(CPI, { fetch: versions(archive, "1.0.5").fetch });
    expect(report).toContain("as SAP names it: `1.2.3` (2).\n- No flow runs another version than the current one");
    expect(report).not.toContain(BY_NUMBER);
  });
});

describe("the files of a script collection", () => {
  it("are counted by folder, without a name that isn't SAP's own", async () => {
    const { fetch } = tenant((at) => {
      if (at.endsWith("/IntegrationRuntimeArtifacts")) {
        return Response.json({ d: { results: [{ Id: "acme", Type: "SCRIPT_COLLECTION", Version: "1.0.0" }] } });
      }
      if (!/^\/api\/v1\/ScriptCollectionDesigntimeArtifacts\(.*\/\$value$/.test(at)) return undefined;
      const paths = ["META-INF/MANIFEST.MF", "src/main/resources/script/acme.groovy", "acme/acme.js", ".project"];
      return new Response(new Uint8Array(zipOf(paths.map((name) => ({ path: name, content: "acme" })))));
    });
    const report = await verifyTenant(CPI, { fetch });
    expect(report).toMatch(
      /- Download of one: 200 in \S+ s, files by folder: `META-INF` \(1\), `src\/main\/resources\/script` \(1\), `another folder` \(1\), `\.` \(1\)\./,
    );
    expect(report).not.toMatch(VALUES);
  });
});

describe("the result of a guideline check", () => {
  const CHECK = { ExecutionId: "acme4711", ArtifactVersion: "Active", ExecutionStatus: "FAIL", ExecutionTime: "1" };
  const GUIDELINE = { GuidelineId: "acme", Compliance: "Non-Compliant", Severity: "High", SkippedBy: "acme" };

  it("is shown in SAP's words, and nobody else's", async () => {
    const { fetch, sent } = tenant((at) => {
      if (at.endsWith("/IntegrationRuntimeArtifacts")) {
        const results = ["acme-1", "acme-2", "acme-3"].map((Id) => ({
          Id,
          Type: "INTEGRATION_FLOW",
          Version: "1.0.0",
        }));
        return Response.json({ d: { results } });
      }
      if (/ExecutionResults\('acme4711'\)$/.test(at)) {
        const results = [GUIDELINE, { ...GUIDELINE, Compliance: "Compliant", Severity: "globex@4711" }];
        return Response.json({ d: { results } });
      }
      if (!at.endsWith("/DesignGuidelineExecutionResults")) return undefined;
      if (at.includes("acme-3")) return new Response("acme says no", { status: 403 });
      return Response.json({ d: { results: at.includes("acme-2") ? [CHECK] : [] } });
    });
    const report = await verifyTenant(CPI, { fetch });
    const said = report.slice(report.indexOf("### Which words does the result of a guideline check have?"));
    expect(said.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      "- Results of checks, by flow: `none` (1), `a result` (1), `403 UPSTREAM_FORBIDDEN` (1).",
      "- `ExecutionStatus`: `FAIL` (1).",
      "- `ArtifactVersion`: `Active` (1).",
      expect.stringMatching(/^- Guidelines of one check: 200 in \S+ s, 2 of them\.$/),
      "- `Compliance`: `Non-Compliant` (1), `Compliant` (1).",
      "- `Applicability`: `undefined` (2).",
      "- `Severity`: `High` (1), `another form` (1).",
      "- `IsGuidelineSkipped`: `undefined` (2).",
    ]);
    expect(report).not.toMatch(VALUES);
    expect(sent.filter((request) => request.startsWith("POST ")).every((one) => one.endsWith(TOKEN_URL))).toBe(true);
  });
});

describe("a run on a tenant with gaps", () => {
  it("names each outcome and tries other entries when one has nothing to read", async () => {
    const empty = Response.json({ d: { results: [] } });
    const refused = () => new Response("acme says no", { status: 403 });
    let attachments = 0;
    const { fetch } = tenant((at) => {
      if (at.endsWith("/api/v1/IntegrationPackages")) return empty.clone();
      if (at.endsWith("/KeystoreEntries")) return refused();
      if (at.endsWith("/LogFiles")) return new Response("", { status: 501 });
      if (at.endsWith("/api/v1/MessageProcessingLogCustomHeaderProperties")) throw new Error("acme broke");
      if (at.endsWith("/api/v1/MessageProcessingLogs")) {
        const entries = ["acme-1", "acme-2", "acme-3"].map((guid) => ({ ...ENTRY, MessageGuid: guid }));
        return Response.json({ d: { results: entries } });
      }
      if (at.endsWith("/Attachments")) return ++attachments < 3 ? empty.clone() : undefined;
      if (at.endsWith("('acme-1')/CustomHeaderProperties")) return new Response("", { status: 404 });
      if (at.endsWith("/CustomHeaderProperties")) return empty.clone();
      return undefined;
    });
    const errors: string[] = [];
    const report = await verifyTenant(CPI, { fetch, log: (line) => errors.push(line) });
    const row = (tool: string, call: string) => rowsOf(report).find((each) => each.tool === tool && each.call === call);

    expect(row("sap_cpi_query_entities", "IntegrationPackages")).toMatchObject({ outcome: "ok, empty", status: "200" });
    expect(row("sap_cpi_manage_package", "get")?.outcome).toBe("no example on this tenant");
    expect(row("sap_cpi_query_entities", "KeystoreEntries")).toMatchObject({
      outcome: "[UPSTREAM_FORBIDDEN]",
      status: "403",
    });
    expect(row("sap_cpi_get_inbound_access_log", "")?.outcome).toBe("[NOT_AVAILABLE]");
    expect(row("sap_cpi_get_message_processing_logs", "attachments")).toMatchObject({
      outcome: "ok",
      status: "200 ×3",
    });
    expect(row("sap_cpi_get_message_processing_logs", "custom_headers")).toMatchObject({
      outcome: "ok, empty",
      status: "404, 200 ×2",
    });
    expect(report).toMatch(/- List of all files: 501 \w+ in \d+\.\d s, files: 0\./);
    expect(report).toContain("- Not configured, so not run: API Management, ");
    // SAP's text helps whoever runs the script, and stays out of the report.
    expect(errors.join("\n")).toContain("acme says no");
    expect(report).not.toMatch(VALUES);
  });

  it("calls nothing when the service fails", async () => {
    const { fetch, sent } = tenant((at) => (at === "/oauth/token" ? new Response("", { status: 401 }) : undefined));
    const report = await verifyTenant(CPI, { fetch });
    expect(sent.filter((request) => request.startsWith("GET "))).toEqual([]);
    expect(rowsOf(report)).toEqual([]);
    expect(report).toContain(
      "- Nothing was called. `UPSTREAM_UNAUTHORIZED`: No access token. Check SAP_CPI_TOKEN_URL, ",
    );
  });
});

describe("the settings of a deployment whose changes need an approval", () => {
  it.each([
    ["confirm", {}],
    ["grant", { MCP_APPROVAL_ISSUER: "https://approvals.acme.example" }],
  ])("don't stop a run that changes nothing: %s", async (mode, more) => {
    const { fetch } = tenant((at) => (at === "/oauth/token" ? new Response("", { status: 401 }) : undefined));
    // Neither names what the mode needs from the server: a state key, or how clients sign in.
    const report = await verifyTenant({ ...CPI, ...more, MCP_APPROVAL: mode }, { fetch });
    expect(report).toContain("- Nothing was called. `UPSTREAM_UNAUTHORIZED`");
  });
});

describe("what a run can't do", () => {
  it("needs a service to call", async () => {
    await expect(verifyTenant({ LOG_LEVEL: "info" })).rejects.toThrow("The settings name no SAP service");
  });

  it("lets no request through that isn't a read", async () => {
    const { fetch, sent } = tenant();
    const recorder = new Recorder(fetch, new Set([TOKEN_URL]));
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "post"]) {
      await expect(recorder.fetch(`https://${CPI_HOST}/api/v1/Queues`, { method })).rejects.toThrow("only reads");
    }
    await recorder.fetch(TOKEN_URL, { method: "POST" });
    expect(sent).toEqual([`POST ${TOKEN_URL}`]);
  });

  it("only counts names that this repository doesn't publish, and reduces texts to a pattern", () => {
    const data = [
      { Id: "acme", Properties: { globexKey: 1, Name: "acme" } },
      { Id: "globex", acmeKey: 2 },
    ];
    expect(shapeOf(data, new Set(["Id", "Properties", "Name"]))).toEqual({
      kind: "list",
      fields: ["Id", "Properties", "Properties.Name"],
      others: 2,
    });
    expect(patternOf("trace_acme_04766fd_2026-12-19.log")).toBe("trace_a_x_9999-99-99.log");
    expect(mediaTypeOf('text/plain; charset="ISO-8859-1"')).toBe("text/plain; charset=iso-8859-1");
    expect(mediaTypeOf("application/vnd.acme.order+json; charset=utf-8")).toBe("another type");
  });
});

describe("the command", () => {
  const folder = mkdtempSync(path.join(tmpdir(), "verify-tenant-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const run = async (settingsFile?: string, ...args: string[]) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env["PATH"],
      HOME: process.env["HOME"],
      SystemRoot: process.env["SystemRoot"],
    };
    if (settingsFile) env["DOTENV_CONFIG_PATH"] = settingsFile;
    const command = ["--import", "tsx", "scripts/verify-tenant.ts", ...args];
    return promisify(execFile)(process.execPath, command, { cwd: ROOT, env }).then(
      ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
      ({ code, stdout, stderr }: { code: number; stdout: string; stderr: string }) => ({ code, stdout, stderr }),
    );
  };

  it("needs a settings file outside the repository", async () => {
    const [none, inside] = await Promise.all([run(), run(path.join(ROOT, "package.json"))]);
    expect(none).toMatchObject({ code: 1, stdout: "" });
    expect(none.stderr).toContain("Set DOTENV_CONFIG_PATH");
    expect(inside).toMatchObject({ code: 1, stdout: "" });
    expect(inside.stderr).toContain("inside this repository");
  }, 30_000);

  it("writes the report, with a call from end to end with a token of the identity provider", async () => {
    const audience = "https://mcp.example.test/mcp";
    const [sap, issuer] = await Promise.all([startStubSap(), startTestIssuer({ audience })]);
    try {
      const settings = {
        SAP_CPI_URL: sap.url,
        SAP_CPI_TOKEN_URL: `${sap.url}/oauth/token`,
        SAP_CPI_CLIENT_ID: "acme-client",
        SAP_CPI_CLIENT_SECRET: "acme-secret",
        SAP_RATE_LIMIT_PER_MINUTE: "0",
        MCP_AUTH_ISSUER: issuer.issuer,
        MCP_AUTH_AUDIENCE: audience,
        VERIFY_CLIENT_ID: "acme-agent",
        VERIFY_CLIENT_SECRET: "acme-secret",
      };
      const file = path.join(folder, "tenant.env");
      const output = path.join(folder, "compatibility.md");
      const lines = Object.entries(settings).map(([name, value]) => `${name}=${value}`);
      writeFileSync(file, lines.join("\n"));

      const { code, stdout, stderr } = await run(file, output);
      expect({ code, stderr }).toMatchObject({ code: 0 });
      expect(stdout).toBe(`Wrote ${output}. Read it before you commit it.\n`);
      const report = readFileSync(output, "utf8");
      expect(report).toContain("## Sign-in with a token of the identity provider");
      expect(report).toMatch(/- Claims of the token: `aud`, `azp`, .*`scope`/);
      expect(report).toMatch(/- The server accepts it and offers \d+ tools\./);
      expect(report).toContain("- Call of `sap_cpi_query_entities`: ok.");
      expect(report).not.toMatch(VALUES);
    } finally {
      await Promise.all([sap.close(), issuer.close()]);
    }
  }, 60_000);
});
