/**
 * tests/conformance/published-requests.test.ts
 *
 * ADR 0015: the server sends only requests that SAP publishes. Every tool runs with the cases of the
 * characterization tests and with the hand-written ones in cases.ts, every resource is read, and each
 * request that leaves the server is compared with SAP's definitions in specs/. The same requests show
 * whether the permission lists of the domains name what SAP asks for.
 */

import { beforeAll, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  type RecordedRequest,
} from "../characterization/harness.js";
import { generateCases, MANUAL_CASES, type ListedTool } from "../characterization/cases.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { createDomainApiClient } from "../../src/core/apiClient.js";
import { isContentPath, isPayloadPath, payloadRefusal } from "../../src/core/export-content.js";
import { isClear } from "../../src/core/http/address.js";
import { DOMAIN_MANIFEST } from "../../src/core/domains.js";
import type { PermissionCalls, SapPermission } from "../../src/core/permissions.js";
import { loadDomainModule } from "../../src/core/registry.js";
import { allTools } from "../support/tools.js";
import { EXTRA_CASES, type ConformanceCase } from "./cases.js";
import { requestCallSites, traceCallSites } from "./call-sites.js";
import { checkRequest, type Finding } from "./check.js";
import { loadAnswers, loadLinks, loadOperations, loadUnused } from "./definitions.js";
import { OPTION_EXCEPTIONS, REQUEST_EXCEPTIONS } from "./exceptions.js";
import { INCLUDED, permissionFor } from "./sap-permissions.js";

const operations = loadOperations();

/** Why the export tool doesn't read an address while payload access is off. */
const refusalOf = ({ domain }: { readonly domain: string }, address: string) => {
  const entry = DOMAIN_MANIFEST.find(({ module }) => module === domain);
  if (!entry) throw new Error(`no domain has the definitions in ${domain}`);
  return payloadRefusal(entry.key, address);
};

/** The caller names the path; the client keeps it inside the published services (tests/core/export.test.ts). */
const CALLER_NAMES_THE_PATH = "sap_export_get";

/** Reads what another tool would change (ADR 0021), so it runs with the cases of all the others. */
const PLAN = "sap_plan_change";

/** SAP's cloud access to an edge runtime, where the partner directory can be changed. */
const EDGE_CLOUD_ACCESS = {
  ...CHARACTERIZATION_ENV,
  SAP_EIC_URL: "https://eic.example.test/location/edge01",
};

interface Sent extends Finding {
  /** Case ID or resource URI. */
  readonly from: string;
  readonly request: string;
  readonly kind: RecordedRequest["kind"];
  readonly module: string;
  /** Undefined for a resource. */
  readonly tool?: string;
  /** For the read of a plan: the tool that would make the change. Its arguments are `args`. */
  readonly planned?: string;
  readonly args: Record<string, unknown>;
}

/** Runs all tools whose name starts with `prefix` and all resources, and checks what they send. */
async function runAll(env: Record<string, string>, prefix: string, reached: Set<string>): Promise<Sent[]> {
  const domains = new Map<string, string>(
    DOMAIN_MANIFEST.map((d) => [new URL(env[`${d.envPrefix}_URL`] ?? "").host, d.module]),
  );
  const h = await connectHarness(env);
  const stopTrace = await traceCallSites(reached);
  const sent: Sent[] = [];
  const check = (from: string, call?: ConformanceCase, planned?: string) => {
    for (const request of h.recorder.calls.splice(0)) {
      if (request.kind === "token") continue;
      const url = new URL(request.url);
      const module = domains.get(url.host) ?? "";
      sent.push({
        from,
        request: `${request.method} ${decodeURIComponent(url.pathname)}${decodeURIComponent(url.search)}`,
        kind: request.kind,
        module,
        tool: planned ? PLAN : call?.tool,
        planned,
        args: call?.args ?? {},
        ...checkRequest(operations, module, request, call?.args),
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
    ].filter((c) => c.tool.startsWith(prefix) && c.tool !== CALLER_NAMES_THE_PATH && c.tool !== PLAN);
    for (const c of cases) {
      h.recorder.respondWith(c.answer);
      await h.client.callTool({ name: c.tool, arguments: c.args });
      check(c.id, c);
      await h.client.callTool({ name: PLAN, arguments: { tool: c.tool, arguments: c.args } });
      check(`plan of ${c.id}`, c, c.tool);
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

/** What the server sent for all tools and resources, once for all tests. */
let everything: Sent[] = [];
const reached = new Set<string>();

beforeAll(async () => {
  everything = [
    ...(await runAll(CHARACTERIZATION_ENV, "", reached)),
    ...(await runAll(EDGE_CLOUD_ACCESS, "sap_eic_", reached)),
  ];
}, 60_000);

describe("ADR 0015: the server sends published requests only", () => {
  let sent: Sent[] = [];
  beforeAll(() => {
    sent = everything;
  });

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

  it("among them every check that a reading call may send with POST (ADR 0024)", async () => {
    const declared = (await allTools()).flatMap(({ checks = [] }) => checks);
    expect(declared.length).toBeGreaterThan(0);
    const posted = new Set(sent.map(({ request }) => request.split("?")[0]));
    expect(declared.filter((path) => !posted.has(`POST ${path}`))).toEqual([]);
  });

  it("needs every exception, and each has a reason and a link to SAP's documentation", () => {
    const used = new Set(sent.map((s) => s.exception));
    const all = [...REQUEST_EXCEPTIONS, ...OPTION_EXCEPTIONS];
    expect(all.filter((exception) => !used.has(exception)).map((e) => e.template)).toEqual([]);
    for (const exception of all) {
      expect(exception.reason.length).toBeGreaterThan(40);
      expect(exception.documentation).toMatch(/^https:\/\/(api\.sap\.com|help\.sap\.com|github\.com\/SAP-docs)\//);
    }
  });
});

describe("ADR 0008: the export tool knows what SAP publishes as a file, a payload or a text of its own", () => {
  it("and takes everything else for data, in which secrets are masked", () => {
    const values = operations.filter(({ method, template }) => method === "GET" && /\/\$value$/i.test(template));
    expect(values.length).toBeGreaterThan(30);
    expect(
      values.filter(({ template }) => !isContentPath(`/api/v1${template}`)).map(({ template }) => template),
    ).toEqual([]);
    // Each of them has the value of the whole entry. None is that of one property, which could be a secret.
    const ofProperties = values
      .filter(({ segments }) => !segments.at(-2)?.key)
      .map(({ segments }) => segments.at(-2)?.name);
    expect([...new Set(ofProperties)].sort()).toEqual([
      ...["Certificate", "ChainResource", "ErrorInformation", "SigningRequest", "Size", "Sshkey"],
    ]);
  });
});

describe("ADR 0015: the export tool takes each address that SAP publishes", () => {
  it("because there is one way only to read it", () => {
    const addresses = operations.filter(({ method }) => method === "GET").map(({ template }) => template);
    expect(addresses.length).toBeGreaterThan(400);
    expect(addresses.filter((address) => !isClear(address))).toEqual([]);
  });
});

describe("ADR 0013: the export tool knows each address of a payload", () => {
  /** Links to objects without a payload of their own. Look at a new one in SAP's definitions before you add it here. */
  const WITHOUT = [
    ...["AdapterAttributes", "ApiDefinitions", "Broker", "BusinessDocument", "BusinessDocumentExtFields"],
    ...["BusinessDocumentNotes", "BusinessDocumentProcessingEvent", "BusinessDocumentProcessingEvents"],
    ...["BusinessDocumentProtocolHeaders", "BusinessDocumentRelations", "ChainCertificates", "Configurations"],
    ...["CustomHeaderProperties", "CustomObjects", "CustomTags", "DefaultValMaps", "EntryPoints", "ErrorDetails"],
    ...[
      "FromId2s",
      "LastErrorDetails",
      "OrphanedInterchange",
      "Properties",
      "Runs",
      "ToIds",
      "ValMapSchema",
      "ValMaps",
    ],
  ];

  it("which is every address with a value in SAP's definitions, except for these", () => {
    const withoutSwitch = operations
      .filter(({ method, template }) => method === "GET" && /\/\$value$/i.test(template))
      .filter((operation) => refusalOf(operation, `/api/v1${operation.template}`) === undefined)
      .map(({ segments }) => segments.at(-2)?.name);
    expect([...new Set(withoutSwitch)].sort()).toEqual([
      ...["Certificate", "ChainResource", "CustomTagConfigurations", "DataTypeDesigntimeArtifacts"],
      ...["DesignGuidelineExecutionResults", "ErrorInformation", "FaultMessageTypeDesigntimeArtifacts"],
      ...["IntegrationDesigntimeArtifacts", "IntegrationPackages", "MessageMappingDesigntimeArtifacts"],
      ...["MessageTypeDesigntimeArtifacts", "Resources", "ScriptCollectionDesigntimeArtifacts"],
      ...["ServiceInterfaceDesigntimeArtifacts", "SigningRequest", "Size", "Sshkey"],
      "ValueMappingDesigntimeArtifacts",
    ]);
  });

  it("and without a value only what the steps of a formula and the events of a connector hold", () => {
    const withoutValue = ({ template }: { readonly template: string }) => !/\/\$value$/i.test(template);
    const hasPayload = ({ fields }: { readonly fields: ReadonlySet<string> }) =>
      fields.has("stepExecutionValues") || fields.has("notifiedData");
    const inJson = loadAnswers()
      .filter(withoutValue)
      .filter((answer) => hasPayload(answer) || /step execution values/i.test(answer.summary))
      .map(({ template }) => template);
    expect(inJson).toHaveLength(10);
    // SAP's file also describes a run with its steps, and no address refers to that. In doubt it is what these return.
    expect(
      loadUnused()
        .filter(hasPayload)
        .map(({ type }) => type),
    ).toEqual(["GetFormulaExecution"]);
    const runs = [
      "/formulas/instances/executions/{executionId}",
      "/formulas/instances/{instanceId}/executions",
      "/formulas/{id}/instances/{instanceId}/executions",
    ];
    const expected = [...inJson, ...runs].sort();

    const reads = operations.filter(({ method }) => method === "GET").filter(withoutValue);
    // People give some objects their names, so they can have the names of SAP's lists. So can the path of a gateway.
    for (const word of ["17", "events", "executions"]) {
      for (const base of ["/api/v1", "/instances/acme/api/v1"]) {
        const at = (template: string) =>
          base + template.replace(/\{\w*(?:Name|[kK]ey\w*|operationId)\}/g, word).replace(/\{[^}]*\}/g, "17");
        const refused = reads.filter((operation) => refusalOf(operation, at(operation.template)) !== undefined);
        expect(refused.map(({ template }) => template).sort(), at("/{objectName}")).toEqual(expected);
      }
    }
  });

  it("also where SAP links to one from another object", () => {
    const withValue = new Set(
      operations.filter(({ template }) => template.endsWith("/$value")).map(({ file }) => file),
    );
    const links = new Set(loadLinks().flatMap(({ file, name }) => (withValue.has(file) ? [name] : [])));
    const at = (name: string) => `/api/v1/Any('1')/${name}/$value`;
    expect([...links].filter((name) => isPayloadPath(at(name)))).toEqual(
      expect.arrayContaining(["Attachments", "BusinessDocumentPayload", "Entries", "SenderFunctionalAcknowledgement"]),
    );
    // A text or a file that is no payload is one of those that the test above is about.
    expect([...links].filter((name) => !isContentPath(at(name))).sort()).toEqual(WITHOUT);
  });
});

describe("ADR 0013: each resource names the tool calls that return the same rows", () => {
  it("and each of those calls sends the same request", async () => {
    const pathOf = ({ request }: Sent) => request.split("?")[0];
    for (const entry of DOMAIN_MANIFEST) {
      for (const { uri, sameAs } of (await loadDomainModule(entry)).resources) {
        const own = new Set(everything.filter(({ from }) => from === uri).map(pathOf));
        expect([own.size, sameAs.length > 0], uri).toEqual([1, true]);
        for (const call of sameAs) {
          const [name, action] = call.split(":");
          const sent = everything.filter(({ tool, args }) => tool === name && (!action || args["action"] === action));
          expect(sent.map(pathOf), `${uri}: ${call}`).toEqual(expect.arrayContaining([...own]));
        }
      }
    }
  });
});

describe("the permission lists name what SAP asks for", () => {
  let sent: Sent[] = [];
  beforeAll(() => {
    sent = everything.filter((s) => s.kind === "api");
  });
  const modules = async () =>
    Promise.all(DOMAIN_MANIFEST.map(async (entry) => ({ entry, module: await loadDomainModule(entry) })));
  /** True when a list of calls covers this one: the tool, and the value of one of its dispatch arguments. */
  const covers = (calls: PermissionCalls, { tool = "", args }: Sent) => {
    const values = calls[tool];
    return values === "all" || (values ?? []).some((value) => Object.values(args).includes(value));
  };

  /** A plan needs what its change needs, and what the list names for the state of that change. */
  const opens = ({ calls, plans = {} }: SapPermission, s: Sent) => {
    if (!s.planned) return covers(calls, s);
    const change = { ...s, tool: s.planned };
    return covers(calls, change) || covers(plans, change);
  };

  it("for every request of every tool, also when it plans a change", async () => {
    const wrong: string[] = [];
    for (const { entry, module } of await modules()) {
      for (const s of sent.filter(({ module: name, tool }) => name === entry.module && tool)) {
        const asked = permissionFor(entry.module, s.request) ?? "(unknown)";
        const listed = module.permissions.filter((permission) => opens(permission, s)).map(({ name }) => name);
        if (!listed.some((name) => name === asked || INCLUDED[name]?.includes(asked))) {
          wrong.push(`${s.from}: ${s.request} needs ${asked}, listed: ${listed.join(", ") || "nothing"}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("without an entry that no request needs", async () => {
    const needless: string[] = [];
    for (const { entry, module } of await modules()) {
      const own = sent.filter(({ module: name }) => name === entry.module);
      for (const { name, opens, calls, plans = {}, optional } of module.permissions) {
        const needed = own.filter(({ request }) => permissionFor(entry.module, request) === name);
        for (const [tool, values] of Object.entries(plans)) {
          for (const value of values) {
            const reads = needed.some((s) => s.planned === tool && covers({ [tool]: [value] }, { ...s, tool }));
            if (!reads) needless.push(`${name} (${opens}): plan of ${tool} ${value}`);
          }
        }
        if (optional) {
          // The answer is kept for ten minutes, so only the first of the tools asks SAP in this run.
          expect(needed.some((s) => covers(calls, s))).toBe(true);
          continue;
        }
        for (const [tool, values] of Object.entries(calls)) {
          for (const value of values === "all" ? [values] : values) {
            const only = { [tool]: value === "all" ? value : [value] } as PermissionCalls;
            if (!needed.some((s) => covers(only, s))) needless.push(`${name} (${opens}): ${tool} ${value}`);
          }
        }
      }
    }
    expect(needless).toEqual([]);
  });

  it("for every tool and every resource", async () => {
    for (const { entry, module } of await modules()) {
      const listed = new Set(module.permissions.flatMap(({ calls }) => Object.keys(calls)));
      expect([...listed].sort()).toEqual(module.tools.map((tool) => tool.name).sort());
      const names = new Set(module.permissions.map(({ name }) => name));
      const resources = sent.filter((s) => s.module === entry.module && !s.tool);
      expect(resources.length).toBeGreaterThan(0);
      for (const { request } of resources) expect(names).toContain(permissionFor(entry.module, request));
    }
  });

  it.each([
    ["the usual addresses", CHARACTERIZATION_ENV, 0],
    // SAP offers only the partner directory there; the client sends nothing else.
    ["SAP's cloud access to an edge runtime", EDGE_CLOUD_ACCESS, 5],
  ])("and a published read that shows it, at %s", async (_where, env, refused) => {
    const config = parseEnvConfig(env);
    let notSent = 0;
    for (const { entry, module } of await modules()) {
      for (const { name, probe } of module.permissions) {
        if (!probe) continue;
        const urls: string[] = [];
        const answer = (input: string | URL | Request, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : String(input);
          if (init?.method === "POST") return Promise.resolve(Response.json({ access_token: "stub" }));
          urls.push(url);
          return Promise.resolve(Response.json({}));
        };
        const { path, query } = typeof probe === "function" ? probe(config) : probe;
        const client = createDomainApiClient(entry.key, config, undefined, { fetch: answer });
        await client.get(path, query).catch((err: unknown) => {
          expect(err).toMatchObject({ code: "NOT_AVAILABLE" });
          notSent++;
        });
        for (const url of urls) {
          const request: RecordedRequest = { method: "GET", url, headers: [], kind: "api" };
          const opens = permissionFor(entry.module, `GET ${decodeURIComponent(new URL(url).pathname)}`);
          expect({ url, opens, ...checkRequest(operations, entry.module, request) }).toEqual({ url, opens: name });
        }
      }
    }
    expect(notSent).toBe(refused);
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

  it("a value that SAP does not list for an option, unless it comes from the caller", () => {
    const list = (options: string, args?: unknown) =>
      check("CloudIntegration", `GET /api/v1/MessageProcessingLogs?${options}`, args);
    expect(list("$orderby=LogEnd%20asc")).toBe("LogEnd asc is no value that SAP lists for $orderby");
    expect(list("$select=MessageGuid,Duration,LogEnd")).toBe("Duration is no value that SAP lists for $select");
    expect(list("$select=MessageGuid,LogEnd&$orderby=Status,LogEnd%20desc")).toBeUndefined();
    expect(list("$select=MessageGuid,Duration", { fields: ["MessageGuid", "Duration"] })).toBeUndefined();
    // OpenAPI 3 has the list in another place.
    const vendors = (field: string) => check("IntegrationAssessment", `GET /intas/entities/v1/Vendor?$select=${field}`);
    expect([vendors("Name"), vendors("Owner")]).toEqual([undefined, "Owner is no value that SAP lists for $select"]);
  });

  it("a required query option that is missing, and an option the server adds although SAP does not offer it", () => {
    expect(check("CloudIntegration", "GET /api/v1/KeystoreEntries")).toBe("required option keystoreName is missing");
    expect(check("CloudIntegration", "GET /api/v1/Variables?$filter=IntegrationFlow%20eq%20'a'")).toBe(
      "option $filter is not offered",
    );
    // What a tenant answered with 501, although SAP has a page that lists these options for the whole API.
    for (const [line, option] of [
      ["GET /api/v1/IntegrationPackages?$top=50&$select=Id", "$select"],
      ["GET /api/v1/MessageProcessingLogs?$top=1&$expand=CustomHeaderProperties", "$expand"],
      ["GET /api/v1/MessageProcessingLogs('a')/Runs?$expand=RunSteps", "$expand"],
    ] as const) {
      expect(check("CloudIntegration", line)).toBe(`option ${option} is not offered`);
    }
    expect(
      check("CloudIntegration", "GET /api/v1/MessageProcessingLogs('a')?$expand=AdapterAttributes"),
    ).toBeUndefined();
    // SAP documents this one for the list of messages, and not for their number.
    const byHeader = "filterCustomHeaderProperties='po_number'%20eq%20'12345'";
    expect(check("CloudIntegration", `GET /api/v1/MessageProcessingLogs?${byHeader}`)).toBeUndefined();
    expect(check("CloudIntegration", `GET /api/v1/MessageProcessingLogs/$count?${byHeader}`)).toBe(
      "option filterCustomHeaderProperties is not offered",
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
