/**
 * tests/security/odata-encoding.test.ts
 *
 * Regression tests for findings S2 (unencoded key predicates redirect
 * requests) and S3 (OData $filter built by string concatenation, CWE-943).
 * Driven through the MCP protocol; outbound requests are captured by a fetch
 * stub, so no SAP endpoint is contacted.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { connectHarness, type ConnectedHarness } from "../characterization/harness.js";

let h: ConnectedHarness;

beforeAll(async () => {
  h = await connectHarness();
});
afterAll(async () => {
  await h.close();
});
beforeEach(() => {
  h.recorder.calls.length = 0;
});

async function call(name: string, args: Record<string, unknown>) {
  const result = await h.client.callTool({ name, arguments: args });
  const api = h.recorder.calls.filter((c) => c.kind === "api");
  return { result, api, paths: api.map((c) => decodeURIComponent(new URL(c.url).pathname)) };
}

function filterOf(url: string): string | null {
  return new URL(url).searchParams.get("$filter");
}

describe("S2: key predicates cannot escape the addressed entity", () => {
  it("sap_cpi_get_entity keeps a crafted predicate inside the entity collection", async () => {
    const { paths } = await call("sap_cpi_get_entity", {
      entity: "IntegrationPackages",
      id: "Id='x')/../../IntegrationRuntimeArtifacts('X'",
    });
    for (const p of paths) expect(p.startsWith("/api/v1/IntegrationPackages(")).toBe(true);
  });

  it("EIC alternative-partner keys must be hex (hexid traversal reproduced in the review)", async () => {
    const key = { action: "get_alternative_partner", hexagency: "41", hexscheme: "53" };
    const crafted = await call("sap_eic_manage_partner_directory", { ...key, hexid: "1')/../Partners('V" });
    expect(crafted.result.isError).toBe(true);
    expect(crafted.api).toEqual([]);

    const { paths } = await call("sap_eic_manage_partner_directory", { ...key, hexid: "4944" });
    expect(paths).toEqual(["/local/api/v1/AlternativePartners(Hexagency='41',Hexscheme='53',Hexid='4944')"]);
  });

  it("IA keys wrapped in parentheses cannot traverse to another API", async () => {
    const { paths } = await call("sap_ia_manage_application", {
      entityType: "application",
      action: "delete",
      id: "('1')/../../../management/v1/ImportContent(')",
    });
    for (const p of paths) expect(p.startsWith("/intas/entities/v1/Application(")).toBe(true);
  });

  it.each(["../../management/v1/ExportContent", "RequestLineItems/../../Vendor", "RequestLineItems('1')", "$count"])(
    "an IA navigation property is one of SAP's names, not a path (%s)",
    async (navigationProperty) => {
      const { result, api } = await call("sap_ia_get_entity", { entity: "Request", id: "1", navigationProperty });
      expect(result.isError).toBe(true);
      expect(api).toEqual([]);
    },
  );

  it("single quotes inside key values are doubled, so composite keys cannot be injected", async () => {
    const { api } = await call("sap_cpi_manage_designtime_artifact", {
      action: "get",
      artifactId: "x',Version='1",
    });
    const raw = new URL(api[0]?.url ?? "https://x").pathname;
    expect(decodeURIComponent(raw)).toBe(
      "/api/v1/IntegrationDesigntimeArtifacts(Id='x'',Version=''1',Version='active')",
    );
  });

  it("EIC authorized-user keys double single quotes", async () => {
    const { paths } = await call("sap_eic_manage_partner_directory", {
      action: "get_authorized_user",
      user: "a',Pid='b",
    });
    expect(paths[0]).toBe("/local/api/v1/AuthorizedUsers('a'',Pid=''b')");
  });

  it("documented composite predicates keep working", async () => {
    const { paths } = await call("sap_cpi_get_entity", {
      entity: "IntegrationDesigntimeArtifacts",
      id: "Id='Flow1',Version='active'",
    });
    expect(paths).toEqual(["/api/v1/IntegrationDesigntimeArtifacts(Id='Flow1',Version='active')"]);
  });
});

describe("S3: OData $filter literals are escaped", () => {
  it("a crafted flow name cannot broaden the MPL filter", async () => {
    const { api } = await call("sap_cpi_get_message_processing_logs", {
      detail: "list",
      integrationFlowName: "x' or Status eq 'FAILED",
    });
    expect(filterOf(api[0]?.url ?? "https://x")).toBe("IntegrationFlowName eq 'x'' or Status eq ''FAILED'");
  });

  it("a valid name containing an apostrophe produces a well-formed filter", async () => {
    const { api } = await call("sap_cpi_get_message_processing_logs", {
      detail: "list",
      status: "FAILED",
      integrationFlowName: "O'Brien Flow",
    });
    expect(filterOf(api[0]?.url ?? "https://x")).toBe("Status eq 'FAILED' and IntegrationFlowName eq 'O''Brien Flow'");
  });

  it.each([
    ["sap_cpi_manage_partner_directory", { category: "authorized_users", action: "list", pid: "P'1" }, "Pid eq 'P''1'"],
    ["sap_cpi_manage_partner_directory", { category: "parameters", action: "list", pid: "P'1" }, "Pid eq 'P''1'"],
    ["sap_apim_get_analytics", { metric: "traffic_summary", apiProxy: "Proxy'1" }, "ApiProxy eq 'Proxy''1'"],
  ])("%s escapes literals in generated filters", async (tool, args, expected) => {
    const { api } = await call(tool, args);
    expect(filterOf(api[0]?.url ?? "https://x")).toBe(expected);
  });

  // SAP supports no $filter on these lists (ADR 0015): the names never reach SAP, or only as a key.
  it.each([
    [{ storeType: "data_store", action: "list_entries", dataStoreName: "D'S" }, "/api/v1/DataStoreEntries"],
    [{ storeType: "variable", action: "list_entries", integrationFlow: "F'1" }, "/api/v1/Variables"],
    [
      { storeType: "data_store", action: "list_entries", dataStoreName: "D'S", integrationFlow: "F'1" },
      "/api/v1/DataStores(DataStoreName='D''S',IntegrationFlow='F''1',Type='')/Entries",
    ],
  ])("sap_cpi_manage_data_store sends no filter for %o", async (args, path) => {
    const { api, paths } = await call("sap_cpi_manage_data_store", args);
    expect(paths).toEqual([path]);
    expect(filterOf(api[0]?.url ?? "https://x")).toBeNull();
  });
});
