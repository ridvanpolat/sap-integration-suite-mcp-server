/**
 * tests/security/output-redaction.test.ts
 *
 * Regression tests for finding S6 (sensitive data reaches the model):
 * secret-bearing fields are masked in model-facing tool output by default,
 * and upstream error results are sanitized and bounded.
 */

import { describe, it, expect, afterEach } from "vitest";
import { connectHarness, CHARACTERIZATION_ENV, textOf, type ConnectedHarness } from "../characterization/harness.js";

let h: ConnectedHarness | undefined;

afterEach(async () => {
  await h?.close();
  h = undefined;
});

function odata(results: unknown): Response {
  return Response.json({ d: Array.isArray(results) ? { results } : results });
}

async function callWith(
  env: Record<string, string>,
  respond: (url: URL) => Response | undefined,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; structured: string; isError: boolean }> {
  h = await connectHarness({ MCP_STRUCTURED_RESULTS: "all", ...env });
  h.recorder.respondWith(({ url }) => respond(url));
  const result = await h.client.callTool({ name, arguments: args });
  return {
    text: textOf(result),
    /** The other form of the same result, which must hide the same (ADR 0016). */
    structured: JSON.stringify(result.structuredContent),
    isError: result.isError === true,
  };
}

describe("S6: secrets are masked in tool output by default", () => {
  it("masks Key-Value Map entry values", async () => {
    const { text, structured } = await callWith(
      CHARACTERIZATION_ENV,
      () => odata([{ name: "paymentApiKey", map_name: "Payments", value: "kvm-secret-value-123" }]),
      "sap_apim_manage_key_value_map",
      { action: "list_entries", mapName: "Payments" },
    );
    for (const form of [text, structured]) {
      expect(form).toContain("paymentApiKey");
      expect(form).not.toContain("kvm-secret-value-123");
      expect(form).toContain("[REDACTED]");
    }
  });

  it("masks developer application keys and secrets", async () => {
    const { text, structured } = await callWith(
      CHARACTERIZATION_ENV,
      () =>
        odata({
          id: "app-1",
          title: "Portal",
          app_key: "app-key-secret-1",
          app_secret: "app-secret-2",
          status_code: "approved",
        }),
      "sap_apim_manage_application",
      { action: "get_api_key", appName: "app-1" },
    );
    for (const form of [text, structured]) {
      expect(form).toContain("approved");
      expect(form).not.toContain("app-key-secret-1");
      expect(form).not.toContain("app-secret-2");
    }
  });

  it("masks Open Connectors instance configuration secrets", async () => {
    const { text, structured } = await callWith(
      CHARACTERIZATION_ENV,
      () =>
        Response.json({
          "oauth.api.key": "oc-api-key-1",
          "oauth.api.secret": "oc-api-secret-2",
          "oauth.user.refresh_token": "oc-refresh-3",
          password: "oc-password-4",
          "base.url": "https://vendor.example.test",
        }),
      "sap_oc_manage_instance",
      { action: "get_config", instanceId: 7 },
    );
    for (const secret of ["oc-api-key-1", "oc-api-secret-2", "oc-refresh-3", "oc-password-4"]) {
      expect(text).not.toContain(secret);
      expect(structured).not.toContain(secret);
    }
    expect(text).toContain("https://vendor.example.test");
    expect(structured).toContain("https://vendor.example.test");
  });

  it("returns raw values only when MCP_REDACT_SECRETS=false is set explicitly", async () => {
    const { text, structured } = await callWith(
      { ...CHARACTERIZATION_ENV, MCP_REDACT_SECRETS: "false" },
      () => odata([{ name: "k", map_name: "M", value: "visible-on-opt-out" }]),
      "sap_apim_manage_key_value_map",
      { action: "list_entries", mapName: "M" },
    );
    expect(text).toContain("visible-on-opt-out");
    expect(structured).toContain("visible-on-opt-out");
  });
});

describe("S6: upstream errors are sanitized", () => {
  it("keeps the SAP error message but not query values or the raw body", async () => {
    const { text, structured, isError } = await callWith(
      CHARACTERIZATION_ENV,
      () =>
        Response.json(
          {
            error: {
              code: "500",
              message: { lang: "en", value: "Internal failure in flow" },
              innererror: { trace: "x".repeat(5000) },
            },
          },
          { status: 500, statusText: "Internal Server Error" },
        ),
      "sap_cpi_query_entities",
      { entity: "IntegrationPackages", filter: "Name eq 'confidential-customer-name'" },
    );
    expect(isError).toBe(true);
    expect(text).toContain("Internal failure in flow");
    expect(text).toContain("500");
    expect(text).not.toContain("confidential-customer-name");
    expect(structured).not.toContain("confidential-customer-name");
    expect(text.length).toBeLessThan(2500);
  });

  it("does not echo HTML gateway pages into the result", async () => {
    const html = `<!DOCTYPE html><html><head><title>502 Bad Gateway</title></head><body>${"<p>internal host 10.1.2.3</p>".repeat(200)}</body></html>`;
    const { text, structured, isError } = await callWith(
      CHARACTERIZATION_ENV,
      () => new Response(html, { status: 502, statusText: "Bad Gateway", headers: { "content-type": "text/html" } }),
      "sap_cpi_query_entities",
      { entity: "IntegrationPackages" },
    );
    expect(isError).toBe(true);
    expect(text).toContain("502");
    expect(text).not.toContain("<html");
    expect(structured).not.toContain("<html");
    expect(text.length).toBeLessThan(2500);
  });
});
