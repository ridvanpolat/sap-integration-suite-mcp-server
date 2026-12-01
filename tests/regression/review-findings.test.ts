/**
 * tests/regression/review-findings.test.ts
 *
 * Regression tests for defects found during the review beyond the seed list:
 *   N1  prompt oc-troubleshoot-instance declared a numeric argument, but MCP
 *       prompt arguments are strings, so no compliant client could call it.
 *   N3  base URLs documented in .env.example carry an API path (APIM, OC);
 *       host-absolute domain paths were appended, duplicating the path.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { connectHarness, CHARACTERIZATION_ENV, type ConnectedHarness } from "../characterization/harness.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
  vi.unstubAllGlobals();
});

describe("N1: prompt arguments are strings", () => {
  it("oc-troubleshoot-instance accepts a numeric instance id passed as a string", async () => {
    h = await connectHarness();
    const prompt = await h.client.getPrompt({ name: "oc-troubleshoot-instance", arguments: { instanceId: "42" } });
    const first = prompt.messages[0]?.content;
    expect(first?.type === "text" ? first.text : "").toContain("42");
  });
});

describe("N3: base URLs that already contain the API path", () => {
  it.each([
    [
      "SAP_APIM_URL",
      "https://apim.example.test/apiportal/api/1.0",
      "sap_apim_query_entities",
      { entity: "APIProxies" },
      "/apiportal/api/1.0/Management.svc/APIProxies",
    ],
    [
      "SAP_OC_URL",
      "https://oc.example.test/elements/api-v2",
      "sap_oc_manage_hub",
      { action: "list" },
      "/elements/api-v2/hubs",
    ],
    [
      "SAP_IA_URL",
      "https://ia.example.test/intas/entities/v1",
      "sap_ia_query_entities",
      { entity: "Application" },
      "/intas/entities/v1/Application",
    ],
  ])("%s=%s does not duplicate the path", async (key, url, tool, args, expectedPath) => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, [key]: url });
    await h.client.callTool({ name: tool, arguments: args });
    const api = h.recorder.calls.filter((c) => c.kind === "api");
    expect(api.map((c) => new URL(c.url).pathname)).toEqual([expectedPath]);
  });
});
