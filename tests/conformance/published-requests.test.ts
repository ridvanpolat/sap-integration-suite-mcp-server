/**
 * tests/conformance/published-requests.test.ts
 *
 * ADR 0015: the server sends only requests that SAP publishes. Every tool runs with the cases of the
 * characterization tests and with the hand-written ones in cases.ts, every resource is read, and each
 * request that leaves the server is compared with SAP's definitions in specs/.
 */

import { beforeAll, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  type RecordedRequest,
} from "../characterization/harness.js";
import { generateCases, MANUAL_CASES, type ListedTool } from "../characterization/cases.js";
import { DOMAIN_MANIFEST } from "../../src/core/domains.js";
import { EXTRA_CASES, type ConformanceCase } from "./cases.js";
import { requestCallSites, traceCallSites } from "./call-sites.js";
import { checkRequest, type Finding } from "./check.js";
import { loadOperations } from "./definitions.js";
import { REQUEST_EXCEPTIONS } from "./exceptions.js";

const operations = loadOperations();

/** The caller names the path; the client keeps it inside the published services (tests/core/export.test.ts). */
const CALLER_NAMES_THE_PATH = "sap_export_get";

/** SAP's cloud access to an edge runtime, where the partner directory can be changed. */
const EDGE_CLOUD_ACCESS = {
  ...CHARACTERIZATION_ENV,
  SAP_EIC_URL: "https://eic.example.test/location/edge01",
};

interface Sent extends Finding {
  readonly from: string;
  readonly request: string;
}

/** Runs all tools whose name starts with `prefix` and all resources, and checks what they send. */
async function runAll(env: Record<string, string>, prefix: string, reached: Set<string>): Promise<Sent[]> {
  const domains = new Map<string, string>(
    DOMAIN_MANIFEST.map((d) => [new URL(env[`${d.envPrefix}_URL`] ?? "").host, d.module]),
  );
  const h = await connectHarness(env);
  const stopTrace = await traceCallSites(reached);
  const sent: Sent[] = [];
  const check = (from: string, args?: unknown) => {
    for (const request of h.recorder.calls.splice(0)) {
      if (request.kind === "token") continue;
      const url = new URL(request.url);
      sent.push({
        from,
        request: `${request.method} ${decodeURIComponent(url.pathname)}${decodeURIComponent(url.search)}`,
        ...checkRequest(operations, domains.get(url.host) ?? "", request, args),
      });
    }
  };
  try {
    freezeNondeterminism();
    const { tools } = await h.client.listTools();
    const cases: ConformanceCase[] = [
      ...generateCases(tools as unknown as ListedTool[]),
      ...MANUAL_CASES,
      ...EXTRA_CASES,
    ].filter((c) => c.tool.startsWith(prefix) && c.tool !== CALLER_NAMES_THE_PATH);
    for (const c of cases) {
      h.recorder.respondWith(c.answer);
      await h.client.callTool({ name: c.tool, arguments: c.args });
      check(c.id, c.args);
    }
    h.recorder.respondWith(undefined);
    const { resources } = await h.client.listResources();
    for (const { uri } of resources) {
      await h.client.readResource({ uri });
      check(uri);
    }
  } finally {
    stopTrace();
    await h.close();
  }
  return sent;
}

describe("ADR 0015: the server sends published requests only", () => {
  const reached = new Set<string>();
  let sent: Sent[] = [];

  beforeAll(async () => {
    sent = [
      ...(await runAll(CHARACTERIZATION_ENV, "", reached)),
      ...(await runAll(EDGE_CLOUD_ACCESS, "sap_eic_", reached)),
    ];
  }, 60_000);

  it("finds an operation in specs/ or a documented exception for every request", () => {
    expect(sent.length).toBeGreaterThan(400);
    const problems = sent.filter((s) => s.problem).map((s) => `${s.request} (${s.from}): ${s.problem}`);
    expect(problems).toEqual([]);
  });

  it("reaches every line of src/domains that sends a request", () => {
    const sites = requestCallSites();
    expect(sites.length).toBeGreaterThan(150);
    expect(sites.filter((site) => !reached.has(site))).toEqual([]);
  });

  it("needs every exception, and each has a reason and a link to SAP's documentation", () => {
    const used = new Set(sent.map((s) => s.exception));
    expect(REQUEST_EXCEPTIONS.filter((exception) => !used.has(exception)).map((e) => e.template)).toEqual([]);
    for (const exception of REQUEST_EXCEPTIONS) {
      expect(exception.reason.length).toBeGreaterThan(40);
      expect(exception.documentation).toMatch(/^https:\/\/(api\.sap\.com|help\.sap\.com|github\.com\/SAP-docs)\//);
    }
  });
});

describe("the check notices requests that SAP does not publish", () => {
  const request = (line: string, extra: Partial<RecordedRequest> = {}): RecordedRequest => {
    const [method, path] = line.split(" ") as [string, string];
    return { method, url: `https://sap.example.test${path}`, headers: [], kind: "api", ...extra };
  };
  const check = (domain: string, line: string, args?: unknown, extra?: Partial<RecordedRequest>) =>
    checkRequest(operations, domain, request(line, extra), args).problem;

  // What 3.0.0 sent, one line per finding.
  it.each([
    ["CloudIntegration", "GET /api/v1/IntegrationRuntimeArtifacts('a')/ErrorInformation"],
    ["CloudIntegration", "GET /api/v1/Parameters"],
    ["CloudIntegration", "GET /api/v1/AlternativePartners('acme')"],
    ["CloudIntegration", "GET /api/v1/Partners('acme')"],
    ["CloudIntegration", "GET /api/v1/DataStoreEntries(DataStoreName='a',Id='b')"],
    ["CloudIntegration", "DELETE /api/v1/Variables('a')"],
    ["CloudIntegration", "GET /api/v1/KeystoreEntries('id_rsa')?keystoreName=system"],
    ["CloudIntegration", "GET /api/v1/IntegrationDesigntimeArtifacts"],
    ["APIManagement", "GET /apiportal/analytics/api/1.0/AnalyticsService/Results"],
    ["APIManagement", "PUT /apiportal/api/1.0/Management.svc/APIProducts('a')"],
    ["APIManagement", "POST /apiportal/api/1.0/Management.svc/KeyMapEntries('a')/keyMapEntryValues"],
    ["APIManagement", "GET /odata/1.0/data.svc/Subscriptions"],
    ["OpenConnectors", "PUT /elements/api-v2/formulas/instances/1/active"],
    ["EdgeIntegrationCell", "GET /api/v1/StringParameters"],
    ["IntegrationAssessment", "GET /intas/entities/v1/Application('1')/Vendors"],
  ])("%s: %s", (domain, line) => {
    expect(check(domain, line)).toBe("no published operation");
  });

  it("a wrong method, a misspelt key, a bare literal for a text key, another service root", () => {
    expect(check("CloudIntegration", "PATCH /api/v1/IntegrationPackages('a')")).toBe("no published operation");
    expect(check("CloudIntegration", "GET /api/v1/IntegrationDesigntimeArtifacts(ID='a',Version='1')")).toBeDefined();
    expect(check("CloudIntegration", "GET /api/v1/IntegrationPackages(1)")).toBe("no published operation");
    expect(check("CloudIntegration", "GET /itspaces/api/v1/IntegrationPackages('a')")).toBe("no published operation");
    expect(check("CloudIntegration", "GET /api/v1/IntegrationPackages('a')")).toBeUndefined();
  });

  it("a required query option that is missing, and an option the server adds although SAP does not offer it", () => {
    expect(check("CloudIntegration", "GET /api/v1/KeystoreEntries")).toBe("required option keystoreName is missing");
    expect(check("CloudIntegration", "GET /api/v1/Variables?$filter=IntegrationFlow%20eq%20'a'")).toBe(
      "option $filter is not offered",
    );
    // The same option is the caller's business when the caller wrote it.
    const filter = "IntegrationFlow eq 'a'";
    expect(
      check("CloudIntegration", "GET /api/v1/Variables?$filter=IntegrationFlow%20eq%20'a'", { filter }),
    ).toBeUndefined();
  });

  it("a request inside a batch that SAP does not show there", () => {
    const batch = "POST /apiportal/api/1.0/Management.svc/$batch";
    const inner = (line: string) => ({ body: `--b\r\n\r\n${line} HTTP/1.1\r\n\r\n{}\r\n--b--` });
    expect(check("APIManagement", batch, {}, inner("PUT APIProducts(name='a')"))).toBeUndefined();
    expect(check("APIManagement", batch, {}, inner("PUT Developers(name='a')"))).toBeDefined();
    expect(check("APIManagement", batch, {}, {})).toBeDefined();
  });

  it("a CSRF handshake with another method or at a service that publishes no token", () => {
    const csrf = { kind: "csrf" as const };
    expect(check("CloudIntegration", "GET /api/v1/", {}, csrf)).toBeUndefined();
    expect(check("CloudIntegration", "HEAD /api/v1/", {}, csrf)).toContain("SAP documents GET");
    expect(check("EdgeIntegrationCell", "GET /api/v1/", {}, csrf)).toContain("no definition publishes a CSRF token");
    expect(check("IntegrationAssessment", "GET /intas/entities/v1/", {}, csrf)).toBeDefined();
  });

  it("a CSRF handshake at a root that only resembles the published one", () => {
    const published = operations.find((o) => o.csrf)!;
    const problem = (server: string, line: string) =>
      checkRequest([{ ...published, servers: [server] }], published.domain, request(line, { kind: "csrf" })).problem;
    expect(problem("/api/v1+", "GET /api/v1+/")).toBeUndefined();
    expect(problem("/api/v1+", "GET /api/v11/")).toBeDefined();
    expect(problem("/location/{id}/api/v1", "GET /location/acme/api/v1/")).toBeUndefined();
    expect(problem("/location/{id}/api/v1", "GET /location/acme/more/api/v1/")).toBeDefined();
  });
});
