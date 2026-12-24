/**
 * tests/regression/published-requests.test.ts
 *
 * ADR 0015, one test per corrected request: what 3.0.0 sent to a path, key or method that SAP doesn't
 * publish. The calls go through the MCP protocol; SAP is a stub, so what SAP answers is taken from its
 * definitions and has not been seen on a tenant.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  textOf,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";

let h: ConnectedHarness;

beforeAll(async () => {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, SAP_MAX_RESULTS: "2" });
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  h.recorder.respondWith(undefined);
  h.recorder.calls.length = 0;
});

async function call(tool: string, args: Record<string, unknown>, answer?: StubResponder) {
  h.recorder.respondWith(answer);
  const result = await h.client.callTool({ name: tool, arguments: args });
  const api = h.recorder.calls.filter((c) => c.kind === "api");
  const text = textOf(result);
  return {
    text,
    isError: result.isError === true,
    /** The data without the pagination note. */
    data: () => JSON.parse(text.split("\n\n[Note:")[0] ?? "") as unknown,
    api,
    sent: api.map((c) => {
      const url = new URL(c.url);
      return `${c.method} ${decodeURIComponent(url.pathname)}${decodeURIComponent(url.search).replace(/\+/g, " ")}`;
    }),
  };
}

const list = (...results: unknown[]) => Response.json({ d: { results } });
const entity = (d: unknown) => Response.json({ d });

type Row = [name: string, tool: string, args: Record<string, unknown>, sent: string];

describe("a call leads to the request SAP publishes", () => {
  const cpi = "/api/v1";
  const apim = "/apiportal/api/1.0/Management.svc";
  const rows: Row[] = [
    [
      "deployment error of a runtime artifact",
      "sap_cpi_manage_runtime_artifact",
      { action: "get_error_info", artifactId: "Flow1" },
      `GET ${cpi}/IntegrationRuntimeArtifacts('Flow1')/ErrorInformation/$value`,
    ],
    [
      "string parameters of a partner, the default",
      "sap_cpi_manage_partner_directory",
      { category: "parameters", action: "list", pid: "acme" },
      `GET ${cpi}/StringParameters?$filter=Pid eq 'acme'`,
    ],
    [
      "one binary parameter",
      "sap_cpi_manage_partner_directory",
      { category: "parameters", action: "get", parameterType: "binary", pid: "acme", id: "logo" },
      `GET ${cpi}/BinaryParameters(Pid='acme',Id='logo')`,
    ],
    [
      "an alternative partner, whose key SAP takes in hex",
      "sap_cpi_manage_partner_directory",
      { category: "alternative_partners", action: "get", agency: "AgencyXYZ", scheme: "LONG", id: "Receiver Premium" },
      // SAP's own examples for these three values.
      `GET ${cpi}/AlternativePartners(Hexagency='4167656E637958595A',Hexscheme='4C4F4E47',Hexid='5265636569766572205072656D69756D')`,
    ],
    [
      "an authorized user, by name instead of partner ID",
      "sap_cpi_manage_partner_directory",
      { category: "authorized_users", action: "get", pid: "acme", id: "acme_tech" },
      `GET ${cpi}/AuthorizedUsers('acme_tech')`,
    ],
    [
      "a data store entry",
      "sap_cpi_manage_data_store",
      { storeType: "data_store", action: "get_entry", dataStoreName: "S", integrationFlow: "F", entryId: "1" },
      `GET ${cpi}/DataStoreEntries(Id='1',DataStoreName='S',IntegrationFlow='F',Type='')`,
    ],
    [
      "an entry of a store that an adapter created",
      "sap_cpi_manage_data_store",
      {
        storeType: "data_store",
        action: "delete_entry",
        dataStoreName: "S",
        integrationFlow: "F",
        entryId: "1",
        type: "AS4",
      },
      `DELETE ${cpi}/DataStoreEntries(Id='1',DataStoreName='S',IntegrationFlow='F',Type='AS4')`,
    ],
    [
      "a global variable",
      "sap_cpi_manage_data_store",
      { storeType: "variable", action: "get_entry", integrationFlow: "", entryId: "last_run" },
      `GET ${cpi}/Variables(VariableName='last_run',IntegrationFlow='')`,
    ],
    [
      "a keystore entry, whose alias SAP takes in hex",
      "sap_cpi_manage_security_material",
      { category: "keystore", action: "get", alias: "id_rsa" },
      // SAP's own example for this alias.
      `GET ${cpi}/KeystoreEntries('69645F727361')?keystoreName=system`,
    ],
    [
      "the keystore, which SAP asks to name",
      "sap_cpi_query_entities",
      { entity: "KeystoreEntries", top: 5 },
      `GET ${cpi}/KeystoreEntries?keystoreName=system&$top=5`,
    ],
    [
      "a keystore entry by alias in the entity tool",
      "sap_cpi_get_entity",
      { entity: "KeystoreEntries", id: "id_rsa" },
      `GET ${cpi}/KeystoreEntries('69645F727361')?keystoreName=system`,
    ],
    [
      "a keystore entry by its hex key in the entity tool",
      "sap_cpi_get_entity",
      { entity: "KeystoreEntries", id: "Hexalias='69645F727361'" },
      `GET ${cpi}/KeystoreEntries('69645F727361')?keystoreName=system`,
    ],
    [
      "expiring certificates",
      "sap_cpi_check_expiring_security_material",
      {},
      `GET ${cpi}/KeystoreEntries?keystoreName=system`,
    ],
    [
      "API analytics",
      "sap_apim_get_analytics",
      { metric: "error_rates", top: 5 },
      "GET /api/1.0/AnalyticsService/Results('UTC')/Set?$top=5&$select=ApiProxy,ResponseCode,Errors,PolicyError,TargetError,CallCount&$filter=ResponseCode ge 400",
    ],
    [
      "API analytics in another time zone",
      "sap_apim_get_analytics",
      { metric: "traffic_summary", top: 5, timeZone: "CET" },
      "GET /api/1.0/AnalyticsService/Results('CET')/Set?$top=5&$select=ApiProxy,ResponseCode,CallCount,Year,Month,Day,Hour",
    ],
    [
      "a new key-value pair",
      "sap_apim_manage_key_value_map",
      { action: "create_entry", mapName: "m", keyName: "k", value: "v" },
      `POST ${apim}/KeyMapEntryValues`,
    ],
    [
      "endpoints of a proxy",
      "sap_apim_manage_proxy",
      { action: "list_endpoints", name: "p" },
      `GET ${apim}/APIProxies('p')?$expand=proxyEndPoints`,
    ],
    [
      "products of an application",
      "sap_apim_manage_application",
      { action: "list_products", appName: "a" },
      `GET ${apim}/Applications('a')?$expand=apiProducts`,
    ],
    [
      "activating a formula instance",
      "sap_oc_manage_formula",
      { action: "set_active", formulaId: 7, instanceId: 42, active: true },
      "PUT /elements/api-v2/formulas/7/instances/42/active",
    ],
    [
      "deactivating a formula instance",
      "sap_oc_manage_formula",
      { action: "set_active", formulaId: 7, instanceId: 42, active: false },
      "DELETE /elements/api-v2/formulas/7/instances/42/active",
    ],
    [
      "deleting a formula instance",
      "sap_oc_manage_formula",
      { action: "delete_instance", formulaId: 7, instanceId: 42 },
      "DELETE /elements/api-v2/formulas/7/instances/42",
    ],
    [
      "the partner directory of an edge runtime",
      "sap_eic_query_entities",
      { entity: "StringParameters" },
      "GET /local/api/v1/StringParameters",
    ],
  ];

  it.each(rows)("%s", async (_name, tool, args, sent) => {
    expect((await call(tool, args)).sent).toContain(sent);
  });
});

describe("a missing key is named, and nothing is sent", () => {
  it.each<[tool: string, args: Record<string, unknown>, named: string[]]>([
    ["sap_cpi_manage_designtime_artifact", { action: "list" }, ["packageId"]],
    [
      "sap_cpi_manage_data_store",
      { storeType: "data_store", action: "get_entry", dataStoreName: "S", entryId: "1" },
      ["integrationFlow"],
    ],
    ["sap_cpi_manage_data_store", { storeType: "data_store", action: "delete_entry" }, ["dataStoreName", "entryId"]],
    ["sap_cpi_manage_data_store", { storeType: "variable", action: "get_entry", entryId: "v" }, ["integrationFlow"]],
    ["sap_cpi_manage_partner_directory", { category: "parameters", action: "get", pid: "acme" }, ["id"]],
    ["sap_cpi_manage_partner_directory", { category: "authorized_users", action: "get", pid: "acme" }, ["id"]],
    [
      "sap_cpi_manage_partner_directory",
      { category: "alternative_partners", action: "get", pid: "acme" },
      ["agency", "scheme", "id"],
    ],
    ["sap_cpi_get_entity", { entity: "DataStoreEntries", id: "1" }, ["DataStoreName", "IntegrationFlow", "Type"]],
    ["sap_cpi_get_entity", { entity: "IntegrationDesigntimeArtifacts", id: "Flow1" }, ["Id", "Version"]],
    ["sap_cpi_get_entity", { entity: "IntegrationDesigntimeArtifacts", id: "Id='Flow1'" }, ["missing: Version"]],
    ["sap_cpi_get_entity", { entity: "IntegrationPackages", id: "Name='P'" }, ["missing: Id", "not a key: Name"]],
    ["sap_cpi_get_entity", { entity: "KeystoreEntries", id: "Hexalias='id_rsa'" }, ["Hexalias", "hex"]],
    ["sap_oc_manage_formula", { action: "set_active", instanceId: 42, active: true }, ["formulaId"]],
    ["sap_oc_manage_formula", { action: "delete_instance", instanceId: 42 }, ["formulaId"]],
    ["sap_oc_get_usage_analytics", { category: "times", from: "2026-12-01" }, ["to"]],
    ["sap_ia_get_entity", { entity: "Request", id: "1", navigationProperty: "Owner" }, ["RequestLineItems"]],
    ["sap_ia_get_entity", { entity: "Vendor", id: "1", navigationProperty: "Products" }, ["none"]],
    ["sap_cpi_query_entities", { entity: "Variables", filter: "VariableName eq 'v'" }, ["filter"]],
  ])("%s %o", async (tool, args, named) => {
    const { text, isError, sent } = await call(tool, args);
    expect(isError).toBe(true);
    expect(text).toMatch(/^\[INVALID_REQUEST\] /);
    for (const name of named) expect(text).toContain(name);
    expect(sent).toEqual([]);
  });
});

describe("what SAP does not offer answers NOT_AVAILABLE with the alternative, and nothing is sent", () => {
  it.each<[tool: string, args: Record<string, unknown>, alternative: string]>([
    ["sap_cpi_query_entities", { entity: "IntegrationDesigntimeArtifacts" }, "sap_cpi_manage_package"],
    ["sap_cpi_get_entity", { entity: "Partners", id: "acme" }, "sap_cpi_manage_partner_directory"],
    ["sap_apim_query_entities", { entity: "Subscriptions" }, "sap_apim_manage_application"],
    ["sap_apim_query_entities", { entity: "RatePlans" }, "SAP offers no request"],
    ["sap_apim_manage_certificate_store", { action: "list_certificates", storeName: "s" }, "API Management UI"],
    ["sap_eic_manage_partner_directory", { action: "delete_partner", pid: "acme" }, "cloud access"],
  ])("%s %o", async (tool, args, alternative) => {
    const { text, isError, sent } = await call(tool, args);
    expect(isError).toBe(true);
    expect(text).toMatch(/^\[NOT_AVAILABLE\] /);
    expect(text).toContain(alternative);
    expect(sent).toEqual([]);
  });
});

describe("lists that SAP can't filter are filtered by the server", () => {
  const entries = [
    { Id: "1", DataStoreName: "A", IntegrationFlow: "F1" },
    { Id: "2", DataStoreName: "B", IntegrationFlow: "F1" },
    { Id: "3", DataStoreName: "A", IntegrationFlow: "F2" },
    { Id: "4", DataStoreName: "A", IntegrationFlow: "F3" },
  ];

  it("entries of one data store, cut at SAP_MAX_RESULTS with a note", async () => {
    const args = { storeType: "data_store", action: "list_entries", dataStoreName: "A" };
    const { data, text, sent } = await call("sap_cpi_manage_data_store", args, () => list(...entries));
    expect(sent).toEqual(["GET /api/v1/DataStoreEntries"]);
    expect(data()).toEqual([entries[0], entries[2]]);
    expect(text).toContain("[Note: Results truncated");
  });

  it("variables of one integration flow, across SAP's pages", async () => {
    const args = { storeType: "variable", action: "list_entries", integrationFlow: "F2" };
    const { data, text, sent } = await call("sap_cpi_manage_data_store", args, ({ url }) =>
      url.searchParams.has("$skiptoken")
        ? list({ VariableName: "v2", IntegrationFlow: "F2" })
        : Response.json({
            d: { results: [{ VariableName: "v1", IntegrationFlow: "F1" }], __next: "Variables?$skiptoken=1000" },
          }),
    );
    expect(sent).toEqual(["GET /api/v1/Variables", "GET /api/v1/Variables?$skiptoken=1000"]);
    expect(data()).toEqual([{ VariableName: "v2", IntegrationFlow: "F2" }]);
    expect(text).not.toContain("[Note:");
  });

  it("top and skip of the entity query", async () => {
    const { data, sent } = await call("sap_cpi_query_entities", { entity: "DataStores", skip: 1, top: 1 }, () =>
      list(...entries),
    );
    expect(sent).toEqual(["GET /api/v1/DataStores"]);
    expect(data()).toEqual([entries[1]]);
  });

  it("one partner out of SAP's list, or a clear miss", async () => {
    const partners = () => list({ Pid: "globex" }, { Pid: "acme" });
    const args = { category: "partners", action: "get" };
    const found = await call("sap_cpi_manage_partner_directory", { ...args, pid: "acme" }, partners);
    expect(found.sent).toEqual(["GET /api/v1/Partners"]);
    expect(found.data()).toEqual({ Pid: "acme" });
    const missing = await call("sap_cpi_manage_partner_directory", { ...args, pid: "initech" }, partners);
    expect(missing.text).toBe('[UPSTREAM_NOT_FOUND] SAP lists no partner with the ID "initech"');
  });
});

describe("answers in the shape they had", () => {
  it("the deployment error, which SAP sends as JSON text", async () => {
    const error = { message: { subsystemName: "CONTENT_DEPLOY", messageText: "Validation failed" } };
    const args = { action: "get_error_info", artifactId: "Flow1" };
    const { data } = await call(
      "sap_cpi_manage_runtime_artifact",
      args,
      () => new Response(JSON.stringify(error), { headers: { "content-type": "text/plain" } }),
    );
    expect(data()).toEqual(error);
  });

  it.each([
    ["OData V2", { results: [{ name: "a" }, { name: "b" }, { name: "c" }] }],
    ["a plain array", [{ name: "a" }, { name: "b" }, { name: "c" }]],
  ])("expanded policies as a list, cut at SAP_MAX_RESULTS (%s)", async (_name, policies) => {
    const { data, text } = await call("sap_apim_manage_proxy", { action: "list_policies", name: "p" }, () =>
      entity({ name: "p", policies }),
    );
    expect(data()).toEqual([{ name: "a" }, { name: "b" }]);
    expect(text).toContain("[Note: Results truncated");
  });

  it("an answer without the requested list is no empty list", async () => {
    const deferred = { __deferred: { uri: "https://apim.example.test/x" } };
    const { text } = await call("sap_apim_manage_product", { action: "list_proxies", name: "p" }, () =>
      entity({ name: "p", apiProxies: deferred }),
    );
    expect(text).toMatch(/^\[UPSTREAM_INVALID_RESPONSE\] .*apiProxies/);
  });
});

describe("publishing an API product", () => {
  const product = {
    name: "Orders",
    title: "Orders für Käufer",
    shortText: "s",
    scope: "",
    description: "d",
    version: "1",
    status_code: "DRAFT",
    isRestricted: false,
    isPublished: false,
    quotaCount: 21,
    quotaInterval: 2,
    quotaTimeUnit: "minute",
    life_cycle: { created_by: "someone" },
  };
  const batchAnswer = (inner: string) =>
    new Response(`--r\r\nContent-Type: application/http\r\n\r\n${inner}\r\n--r--`, {
      status: 202,
      headers: { "content-type": "multipart/mixed; boundary=r" },
    });
  const publish = (inner: string) =>
    call("sap_apim_manage_product", { action: "publish", name: "Orders" }, ({ url }) =>
      url.pathname.endsWith("/$batch") ? batchAnswer(inner) : entity(product),
    );

  it("reads the product and updates it in a batch, as SAP publishes it", async () => {
    const { data, sent, api } = await publish("HTTP/1.1 204 No Content\r\n");
    const service = "/apiportal/api/1.0/Management.svc";
    expect(sent).toEqual([`GET ${service}/APIProducts('Orders')`, `POST ${service}/$batch`]);
    expect(data()).toEqual({ success: true, publishedProduct: "Orders" });

    const body = api[1]?.body ?? "";
    const [head = "", json = ""] = body.split("\r\n\r\n{");
    expect(head).toMatch(/^--batch_[\w-]+\r\nContent-Type: multipart\/mixed; boundary=changeset_[\w-]+\r\n/);
    expect(head).toContain("PUT APIProducts(name='Orders') HTTP/1.1\r\n");
    const change = `{${json.split("\r\n")[0]}`;
    // The length counts bytes, not characters.
    expect(head).toContain(`Content-Length: ${Buffer.byteLength(change)}`);
    const { life_cycle: _, ...kept } = product;
    expect(JSON.parse(change)).toEqual({ ...kept, status_code: "PUBLISHED", isPublished: true });
  });

  it("reports the status inside the batch, which SAP accepts with 202 also when the change fails", async () => {
    const { text, isError } = await publish(
      'HTTP/1.1 403 Forbidden\r\nContent-Type: application/json\r\n\r\n{"error":{"message":{"value":"no role"}}}',
    );
    expect(isError).toBe(true);
    expect(text).toMatch(/^\[UPSTREAM_FORBIDDEN\] SAP API Error \[403 Forbidden\]/);
    expect(text).toContain("no role");
  });

  it("does not report success when the batch answer holds no result", async () => {
    expect((await publish("")).text).toMatch(/^\[UPSTREAM_INVALID_RESPONSE\] /);
  });
});

describe("a tenant in Cloud Foundry", () => {
  let cf: ConnectedHarness;

  beforeAll(async () => {
    const host = "https://acme.it-cpi018.cfapps.eu10-003.hana.ondemand.com";
    cf = await connectHarness({ ...CHARACTERIZATION_ENV, SAP_CPI_URL: `${host}/api/v1` });
  });
  afterAll(async () => {
    await cf.close();
  });

  it.each([
    ["sap_cpi_query_entities", { entity: "CertificateUserMappings" }],
    ["sap_cpi_get_entity", { entity: "CertificateUserMappings", id: "map1" }],
    ["sap_cpi_manage_security_material", { category: "certificate_mappings", action: "list" }],
    ["sap_cpi_manage_security_material", { category: "certificate_mappings", action: "get", alias: "map1" }],
    ["sap_export_get", { domain: "cloud-integration", path: "/api/v1/CertificateUserMappings" }],
  ])("%s %j: SAP offers certificate-to-user mappings in Neo only", async (name, args) => {
    cf.recorder.calls.length = 0;
    const result = await cf.client.callTool({ name, arguments: args });
    expect(textOf(result)).toMatch(/^\[NOT_AVAILABLE\] SAP offers CertificateUserMappings in the Neo environment only/);
    expect(cf.recorder.calls).toEqual([]);
  });

  it("the check of expiring security material reads the keystore alone and says so", async () => {
    cf.recorder.calls.length = 0;
    const result = await cf.client.callTool({ name: "sap_cpi_check_expiring_security_material", arguments: {} });
    expect(JSON.parse(textOf(result))).toMatchObject({
      summary: { keystoreEntries: 0, certificateUserMappings: "not available on this tenant" },
      complete: true,
    });
    const api = cf.recorder.calls.filter((c) => c.kind === "api").map((c) => new URL(c.url).pathname);
    expect(api).toEqual(["/api/v1/KeystoreEntries"]);
  });
});
