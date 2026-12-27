/**
 * tests/core/content-settings.test.ts
 *
 * What a deployment needs before it may change scripts and mappings (docs/adr/0023, sections 1 and 6), and what
 * `--check` says about one that may.
 */

import { describe, expect, it } from "vitest";
import { parseEnvConfig } from "../../src/config/env.js";
import { unsafeSettings } from "../../src/config/unsafe.js";

const CHANGE = "sap_cpi_change_artifact_content";
const DEPLOY = "sap_cpi_manage_designtime_artifact";
const WRITES = {
  MCP_ALLOW_CONTENT_WRITES: "true",
  MCP_WRITE_PACKAGES: "acme, acme_test",
  MCP_LANDSCAPE: "dev",
  MCP_ALLOWED_TOOLS: CHANGE,
};
const APPROVED = { MCP_ALLOWED_TOOLS: "", MCP_CUSTOMER: "acme", MCP_TENANT: "acme-dev" };

/** What a deployment with these settings says when it doesn't start; undefined when it does. */
function refusal(env: Record<string, string>): string | undefined {
  try {
    parseEnvConfig({ ...WRITES, ...env });
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

describe("changing content", () => {
  it("is off unless somebody switches it on", () => {
    expect(parseEnvConfig({}).content).toEqual({ reads: false, writes: false, packages: [] });
    expect(parseEnvConfig(WRITES).content).toEqual({ reads: false, writes: true, packages: ["acme", "acme_test"] });
  });

  it("needs the packages that may be changed", () => {
    expect(refusal({ MCP_WRITE_PACKAGES: "" })).toContain("MCP_WRITE_PACKAGES");
    expect(refusal({ MCP_WRITE_PACKAGES: " , " })).toContain("MCP_WRITE_PACKAGES");
  });

  it.each(["*", "acme*", "acme?", "acme orders", "acme\u200b", "acme;globex"])(
    "takes no package like %j, and doesn't repeat it",
    (id) => {
      const text = refusal({ MCP_WRITE_PACKAGES: `acme,${id}` });
      expect(text).toContain("Entry 2 isn't one");
      expect(text).not.toContain(id === "*" ? "`*`" : id);
    },
  );

  it.each(["prod", ""])("needs a tenant for development or tests, not %j", (MCP_LANDSCAPE) => {
    expect(refusal({ MCP_LANDSCAPE })).toContain("MCP_LANDSCAPE=dev or MCP_LANDSCAPE=test");
    // It is about the setting, whoever may use it.
    expect(refusal({ MCP_LANDSCAPE, MCP_TOOL_PROFILE: "read-only" })).toContain("MCP_LANDSCAPE");
  });

  it("works for a tenant for tests", () => {
    expect(refusal({ MCP_LANDSCAPE: "test" })).toBeUndefined();
  });

  it("names everything that is missing", () => {
    const text = refusal({ MCP_WRITE_PACKAGES: "", MCP_LANDSCAPE: "", MCP_ALLOWED_TOOLS: "" });
    for (const name of ["MCP_WRITE_PACKAGES", "MCP_LANDSCAPE", DEPLOY]) expect(text).toContain(name);
  });
});

describe("a deployment that could write a script and deploy it", () => {
  it.each(["", `${CHANGE},${DEPLOY}`, `${CHANGE},${DEPLOY}:deploy`, `${CHANGE}:add_resource,${DEPLOY}:deploy`])(
    "doesn't start without approvals: %j",
    (MCP_ALLOWED_TOOLS) => {
      const text = refusal({ MCP_ALLOWED_TOOLS });
      expect(text).toContain(`Leave ${DEPLOY}:deploy out with MCP_ALLOWED_TOOLS, or set MCP_APPROVAL`);
    },
  );

  it.each<[string, Record<string, string>]>([
    ["it can't deploy", { MCP_ALLOWED_TOOLS: `${CHANGE},${DEPLOY}:get,${DEPLOY}:deploy_status` }],
    ["it can't change content", { MCP_ALLOWED_TOOLS: `${DEPLOY},sap_cpi_manage_package` }],
    ["it only plans", { MCP_ALLOWED_TOOLS: "", MCP_TOOL_PROFILE: "read-only" }],
    ["the user is asked", { ...APPROVED, MCP_APPROVAL: "confirm" }],
    [
      "somebody signs each approval",
      { ...APPROVED, MCP_APPROVAL: "grant", MCP_APPROVAL_ISSUER: "https://approvals.example.test" },
    ],
  ])("starts when %s", (_what, env) => {
    expect(refusal(env)).toBeUndefined();
  });
});

describe("the check of a deployment", () => {
  const SERVICES = { SAP_EIC_URL: "https://eic.example.test", SAP_OC_URL: "https://oc.example.test" };
  const NEIGHBOURS = "sap_eic_manage_partner_directory,sap_oc_manage_formula,sap_oc_manage_vdr";
  const said = (env: Record<string, string | undefined>) =>
    unsafeSettings(parseEnvConfig({ ...WRITES, ...SERVICES, ...env }), {}).filter((text) =>
      text.includes("MCP_ALLOW_CONTENT_WRITES"),
    );

  it("says what changing content means, where somebody can do it", () => {
    expect(said({})).toEqual([expect.stringMatching(/^MCP_ALLOW_CONTENT_WRITES=true: .*MCP_WRITE_PACKAGES/)]);
    expect(said({ MCP_ALLOWED_TOOLS: DEPLOY })).toEqual([]);
    expect(said({ MCP_ALLOWED_TOOLS: "", MCP_TOOL_PROFILE: "read-only" })).toEqual([]);
    expect(said({ MCP_ALLOW_CONTENT_WRITES: "false" })).toEqual([]);
  });

  it("names tools next to it that change what runs without a deployment", () => {
    const both = said({ MCP_ALLOWED_TOOLS: `${CHANGE},${NEIGHBOURS}` });
    expect(both).toHaveLength(4);
    expect(both[1]).toMatch(/^sap_eic_manage_partner_directory is offered next to/);
    expect(both[2]).toMatch(/^sap_oc_manage_formula is offered next to/);
    expect(both[3]).toMatch(/^sap_oc_manage_vdr is offered next to/);
  });

  it.each([
    "sap_eic_manage_partner_directory:create_string_parameter",
    "sap_eic_manage_partner_directory:update_string_parameter",
    "sap_eic_manage_partner_directory:create_binary_parameter",
    "sap_eic_manage_partner_directory:update_binary_parameter",
    "sap_oc_manage_formula:create",
    "sap_oc_manage_formula:update",
    "sap_oc_manage_vdr:create_transformation",
  ])("names a tool also if %s is all that is offered of it", (action) => {
    expect(said({ MCP_ALLOWED_TOOLS: `${CHANGE},${action}` })).toHaveLength(2);
  });

  it.each<[string, Record<string, string | undefined>]>([
    ["their service isn't connected", { SAP_EIC_URL: undefined, SAP_OC_URL: undefined }],
    ["they only read", { MCP_ALLOWED_TOOLS: `${CHANGE},sap_oc_manage_formula:list,sap_oc_manage_formula:get` }],
    ["each change needs an approval", { ...APPROVED, MCP_APPROVAL: "confirm" }],
  ])("doesn't name them when %s", (_what, env) => {
    expect(said({ MCP_ALLOWED_TOOLS: `${CHANGE},${NEIGHBOURS}`, ...env })).toHaveLength(1);
  });
});
