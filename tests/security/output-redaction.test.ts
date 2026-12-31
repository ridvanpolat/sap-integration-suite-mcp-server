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

  describe("the parameters of an integration flow", () => {
    const parameter = (name: string, value: unknown) => ({
      ParameterKey: name,
      ParameterValue: value,
      DataType: "xsd:string",
      Description: `About ${name}`,
    });
    const SECRET = [
      parameter("db_password", "tiger-1"),
      parameter("Receiver API Key", "tiger-2"),
      parameter("OAuthClientSecret", "tiger-3"),
      parameter("Access Token", "tiger-4"),
      parameter("PWD", "tiger-5"),
      // As the name of a field, neither of them would count.
      parameter("db_password_old", "tiger-6"),
      parameter("Access Key", "tiger-7"),
    ];
    const SHOWN = [
      parameter("Receiver_Address", "https://erp.example.test/orders?client=100"),
      parameter("db_password_alias", "ERP_DB"),
      parameter("Token URL", "https://login.example.test/oauth/token"),
      parameter("Private Key Alias", "acme_signing"),
      parameter("Order Limit", "10"),
      // That nobody has set a value is worth knowing, and no secret.
      parameter("other_password", ""),
      parameter("new_password", null),
    ];
    type Result = [tool: string, args: Record<string, unknown>, answer: (rows: unknown) => unknown];
    /** Every way to get SAP's rows, and where they stand in SAP's answer. */
    const RESULTS: Result[] = [
      ["sap_cpi_manage_designtime_artifact", { action: "configurations", artifactId: "acme_orders" }, (rows) => rows],
      [
        "sap_cpi_get_entity",
        {
          entity: "IntegrationDesigntimeArtifacts",
          id: "Id='acme_orders',Version='active'",
          expand: "Configurations",
        },
        (rows) => ({ Id: "acme_orders", Configurations: { results: rows } }),
      ],
      [
        "sap_cpi_query_entities",
        { entity: "IntegrationPackages", expand: "IntegrationDesigntimeArtifacts/Configurations" },
        (rows) => [
          { Id: "acme", IntegrationDesigntimeArtifacts: { results: [{ Configurations: { results: rows } }] } },
        ],
      ],
      [
        "sap_export_get",
        {
          domain: "cloud-integration",
          path: "/api/v1/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='active')/Configurations",
        },
        (rows) => rows,
      ],
    ];
    const rowsIn = (node: unknown): unknown[] => {
      if (typeof node !== "object" || node === null) return [];
      return "ParameterKey" in node ? [node] : Object.values(node).flatMap(rowsIn);
    };
    const read = async ([tool, args, answer]: Result, rows: unknown, env: Record<string, string> = {}) => {
      const { text, structured } = await callWith(
        { ...CHARACTERIZATION_ENV, ...env },
        () => odata(answer(rows)),
        tool,
        args,
      );
      const inText = rowsIn(JSON.parse(text));
      // The export tool has its own form, and no other.
      if (tool !== "sap_export_get") expect(rowsIn(JSON.parse(structured))).toEqual(inText);
      return inText;
    };

    it.each(RESULTS)("are shown without the values of those that are named like a secret: %s", async (...result) => {
      const masked = SECRET.map((row) => ({ ...row, ParameterValue: "[REDACTED]" }));
      expect(await read(result, [...SECRET, ...SHOWN])).toEqual([...masked, ...SHOWN]);
    });

    it.each(RESULTS)("are shown as SAP has them when MCP_REDACT_SECRETS=false is set: %s", async (...result) => {
      const rows = [...SECRET, ...SHOWN];
      expect(await read(result, rows, { MCP_REDACT_SECRETS: "false" })).toEqual(rows);
    });

    it("are masked by the same names as in the description of the flow", async () => {
      const rows = [...SECRET, ...SHOWN];
      const { structured } = await callWith(
        CHARACTERIZATION_ENV,
        ({ pathname }) => {
          if (pathname.endsWith("/Configurations")) return odata(rows);
          if (pathname.endsWith("/$value")) return Response.json({}, { status: 403 });
          if (pathname.endsWith("/$count")) return new Response("0");
          return odata(pathname.includes("/IntegrationDesigntimeArtifacts(") ? { Id: "acme_orders" } : []);
        },
        "sap_cpi_describe_integration_flow",
        { integrationFlowId: "acme_orders" },
      );
      const { item } = JSON.parse(structured) as {
        item: { parameters: Array<{ untrusted: { name: string; value: string } }> };
      };
      expect(item.parameters).toHaveLength(rows.length);
      const masked = item.parameters.filter(({ untrusted }) => untrusted.value === "[REDACTED]");
      expect(masked.map(({ untrusted }) => untrusted.name)).toEqual(SECRET.map((row) => row.ParameterKey));
    });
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
