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

  describe("the entries of a Key-Value Map", () => {
    const entry = { map_name: "Payments", name: "backend", value: "tiger-8" };
    const nested = [{ name: "Payments", keyMapEntryValues: { results: [entry] } }];
    const exported = (path: string, query?: Record<string, string>) => {
      const address = `/apiportal/api/1.0/Management.svc/${path}`;
      return ["sap_export_get", { domain: "api-management", path: address, ...(query && { query }) }] as const;
    };
    const WAYS: ReadonlyArray<readonly [tool: string, args: Record<string, unknown>, answer: unknown]> = [
      ["sap_apim_query_entities", { entity: "KeyMapEntries", expand: "keyMapEntryValues" }, nested],
      [...exported("KeyMapEntries", { $expand: "keyMapEntryValues" }), nested],
      [...exported("KeyMapEntries", { $expand: "*" }), nested],
      [...exported("KeyMapEntries('Payments')/keyMapEntryValues"), [entry]],
      [...exported("KeyMapEntryValues"), [entry]],
      [...exported("%4BeyMapEntryValues", { $select: "value" }), [{ value: "tiger-8" }]],
      [...exported("KeyMapEntryValues(map_name='Payments',name='backend')/value"), { value: "tiger-8" }],
      [...exported("GenericKeyMapEntryValues"), [{ mapName: "Payments", name: "backend", value: "tiger-8" }]],
      [
        ...exported("GenericKeyMapEntries", { $expand: "*" }),
        [{ name: "Payments", genericKeyMapEntryValues: { results: [{ value: "tiger-8" }] } }],
      ],
    ];
    it.each(WAYS)("have no value in any result: %s %j", async (tool, args, answer) => {
      const read = (env: Record<string, string> = {}) =>
        callWith({ ...CHARACTERIZATION_ENV, ...env }, () => odata(answer), tool, args);
      const { text, structured } = await read();
      expect(text + structured).not.toContain("tiger-8");
      expect(text).toContain("[REDACTED]");
      if (text.includes("name")) expect(text).toMatch(/backend|Payments/);
      expect((await read({ MCP_REDACT_SECRETS: "false" })).text).toContain("tiger-8");
    });

    const attributes = { title: "Shop", attributes: { results: [{ name: "color", value: "blue" }] } };
    it.each<[tool: string, args: Record<string, unknown>, answer: unknown]>([
      ["sap_apim_query_entities", { entity: "Applications", expand: "attributes" }, { d: { results: [attributes] } }],
      [...exported("Applications", { $expand: "attributes" }), { d: { results: [attributes] } }],
      // A whole list has this name in OData 4.
      [
        "sap_export_get",
        { domain: "integration-assessment", path: "/intas/entities/v1/Application" },
        { "@odata.count": 1, value: [{ Id: "1", Name: "blue" }] },
      ],
    ])("and what else is called `value` stays: %s %j", async (tool, args, answer) => {
      const { text } = await callWith(CHARACTERIZATION_ENV, () => Response.json(answer), tool, args);
      expect(text).toContain("blue");
      expect(text).not.toContain("[REDACTED]");
    });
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

  describe("the settings of a connector, with the name in one field and the value in another", () => {
    const setting = (key: string, value: string) => ({ id: 1, key, name: `About ${key}`, propertyValue: value });
    const SECRET = [
      setting("oauth.api.key", "tiger-1"),
      setting("oauth.api.secret", "tiger-2"),
      setting("oauth.user.refresh_token", "tiger-3"),
      setting("password", "tiger-4"),
      setting("aws.secret.access.key", "tiger-5"),
      { ...setting("private.key", ""), defaultValue: "tiger-6" },
    ];
    const SHOWN = [
      setting("base.url", "https://vendor.example.test"),
      setting("oauth.token.url", "https://login.example.test/token"),
      { ...setting("oauth.scope", "read"), defaultValue: "read write" },
      setting("filter.response.nulls", "true"),
    ];
    const list = [...SECRET, ...SHOWN];
    it.each<[tool: string, args: Record<string, unknown>, answer: unknown]>([
      ["sap_oc_manage_instance", { action: "get_config", instanceId: 7 }, list],
      ["sap_oc_manage_instance", { action: "get", instanceId: 7 }, { id: 7, element: { configuration: list } }],
      ["sap_export_get", { domain: "open-connectors", path: "/elements/api-v2/instances/7/configuration" }, list],
    ])("are masked by their name: %s %j", async (tool, args, answer) => {
      const read = (env: Record<string, string> = {}) =>
        callWith({ ...CHARACTERIZATION_ENV, ...env }, () => Response.json(answer), tool, args);
      const { text, structured } = await read();
      expect(text + structured).not.toContain("tiger");
      for (const { key, propertyValue } of SHOWN) {
        expect(text).toContain(key);
        expect(text).toContain(propertyValue);
      }
      expect(text).toContain("read write");
      expect((await read({ MCP_REDACT_SECRETS: "false" })).text.match(/tiger/g)).toHaveLength(SECRET.length);
    });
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

  describe("values whose name stands in another field", () => {
    type Way = [tool: string, args: Record<string, unknown>, answer: (rows: unknown) => unknown];
    const asList = (rows: unknown) => rows;
    const inside = (field: string) => (rows: unknown) => [
      { Pid: "acme", MessageGuid: "AG1", [field]: { results: rows } },
    ];
    const exported = (path: string, answer: Way[2] = asList, query?: Record<string, string>): Way => [
      "sap_export_get",
      { domain: "cloud-integration", path: `/api/v1/${path}`, ...(query && { query }) },
      answer,
    ];
    const proxies = "/apiportal/api/1.0/Management.svc/APIProxies";
    const endPoints = (rows: unknown) => [
      { name: "Orders", proxyEndPoints: { results: [{ id: "1", properties: { results: rows } }] } },
    ];
    const times = { CreatedBy: "anna", CreatedTime: "/Date(1516202307726)/", LastModifiedBy: "anna" };
    const parameter = (name: string, value: string | null) => ({ Pid: "acme", Id: name, ...times, Value: value });
    const header = (name: string, value: string | null) => ({
      Id: "166",
      Name: name,
      Value: value,
      Log: { __deferred: { uri: "MessageProcessingLogCustomHeaderProperties('166')/Log" } },
    });
    const KINDS = [
      {
        kind: "string parameters of the Partner Directory",
        secret: ["db_password", "OAUTH_CLIENT_SECRET", "API_KEY", "access token 2", "Backend_Authorization"],
        // An alias names what SAP keeps in its own store, also if the name of the parameter doesn't say so.
        shown: ["ADDRESS", "DB_PASSWORD_ALIAS", "TOKEN_URL", "PRIVATE_KEY"],
        row: parameter,
        ways: [
          ["sap_cpi_manage_partner_directory", { category: "parameters", action: "list" }, asList],
          ["sap_cpi_query_entities", { entity: "Partners", expand: "StringParameters" }, inside("StringParameters")],
          ["sap_eic_manage_partner_directory", { action: "list_string_parameters" }, asList],
          ["sap_eic_query_entities", { entity: "StringParameters" }, asList],
          ["sap_eic_query_entities", { entity: "Partners", expand: "StringParameters" }, inside("StringParameters")],
          exported("StringParameters"),
          exported("Partners", inside("StringParameters"), { $expand: "StringParameters" }),
        ] satisfies Way[],
      },
      {
        kind: "custom header properties of a message",
        secret: [
          "Authorization",
          "Proxy-Authorization",
          "X-API-Key",
          "Ocp-Apim-Subscription-Key",
          "Set-Cookie",
          "pwd_2",
        ],
        shown: ["order_number", "Token-Type", "SAP_Sender"],
        row: header,
        ways: [
          ["sap_cpi_get_message_processing_logs", { messageGuid: "AG1", detail: "custom_headers" }, asList],
          [
            "sap_cpi_get_entity",
            { entity: "MessageProcessingLogs", id: "AG1", expand: "CustomHeaderProperties" },
            (rows) => ({ MessageGuid: "AG1", CustomHeaderProperties: { results: rows } }),
          ],
          ["sap_eic_get_message_processing_logs", { action: "custom_header_properties", messageGuid: "AG1" }, asList],
          exported("MessageProcessingLogs('AG1')/CustomHeaderProperties"),
          exported("MessageProcessingLogs", inside("CustomHeaderProperties"), { $expand: "CustomHeaderProperties" }),
          exported("MessageProcessingLogCustomHeaderProperties"),
        ] satisfies Way[],
      },
      {
        kind: "headers of a stored or traced message, and what else SAP sends as `Name` and `Value`",
        secret: ["Authorization", "X-API-Key", "Cookie", "Private-Key", "session_token_id"],
        shown: ["Content-Type", "SAP_Sender", "token_endpoint"],
        row: (name: string, value: string | null) => ({ MessageId: "sap-it-1", Name: name, Value: value }),
        ways: [
          ["sap_eic_manage_message_store", { action: "list_entry_properties", entryId: "e1" }, asList],
          ["sap_eic_manage_message_store", { action: "list_attachment_properties", attachmentId: "a1" }, asList],
          ["sap_eic_get_message_processing_logs", { action: "adapter_attributes", messageGuid: "AG1" }, asList],
          ["sap_eic_manage_job", { action: "get", jobId: "42" }, (rows) => ({ JobId: "42", Parameters: rows })],
          exported("MessageStoreEntries('e1')/Properties"),
          exported("MessageStoreEntryAttachments('a1')/Properties"),
          exported("TraceMessages(1L)/Properties"),
          exported("TraceMessages(1L)/ExchangeProperties"),
          exported("MessageProcessingLogRunSteps(RunId='1',ChildCount=1)/RunStepProperties"),
          exported("MessageProcessingLogs('AG1')/AdapterAttributes"),
        ] satisfies Way[],
      },
      {
        kind: "runtime parameters of the Edge Integration Cell",
        secret: ["PROXY_PASSWORD", "BROKER_TOKEN", "PRIVATE_KEY"],
        shown: ["CPU_LIMIT", "TOKEN_URL"],
        row: (name: string, value: string | null) => ({ ID: name, IsDefault: false, Value: value }),
        ways: [
          ["sap_eic_manage_component", { action: "runtime_parameters", componentId: "WORKER" }, asList],
        ] satisfies Way[],
      },
      {
        kind: "properties of an endpoint in API Management",
        secret: ["backend_password", "X-API-Key"],
        shown: ["connect.timeout.millis", "token_url"],
        row: (name: string, value: string | null) => ({ id: "1", name, value }),
        ways: [
          ["sap_apim_query_entities", { entity: "APIProxies", expand: "proxyEndPoints/properties" }, endPoints],
          [
            "sap_export_get",
            { domain: "api-management", path: proxies, query: { $expand: "proxyEndPoints/properties" } },
            endPoints,
          ],
        ] satisfies Way[],
      },
      {
        kind: "values of a step in Open Connectors",
        secret: ["getToken.response.body", "getToken.request.headers", "trigger.args.password"],
        shown: ["trigger.args.order", "getToken.request.url", "getToken.response.code", "getToken.error"],
        row: (name: string, value: string | null) => ({ id: 1, key: name, value }),
        ways: [
          [
            "sap_oc_manage_formula",
            { action: "get_execution", executionId: 7 },
            (rows) => ({ id: 7, stepExecutions: [{ id: 1, stepExecutionValues: rows }] }),
          ],
        ] satisfies Way[],
      },
    ];
    /** The rows, and what they have as a value. */
    const rowsIn = (node: unknown): Array<Record<string, unknown>> => {
      if (typeof node !== "object" || node === null) return [];
      return "Value" in node || "value" in node ? [{ ...node }] : Object.values(node).flatMap(rowsIn);
    };
    const read = async ([tool, args, answer]: Way, rows: unknown, env: Record<string, string> = {}) => {
      const settings = { ...CHARACTERIZATION_ENV, ...env };
      const { text, structured } = await callWith(settings, () => odata(answer(rows)), tool, args);
      const inText = rowsIn(JSON.parse(text));
      if (tool !== "sap_export_get") expect(rowsIn(JSON.parse(structured))).toEqual(inText);
      return inText;
    };

    it("are masked as well when SAP answers with what it has just saved", async () => {
      const env = { ...CHARACTERIZATION_ENV, SAP_EIC_URL: "https://eic.example.test/location/edge01" };
      const create = async (id: string) => {
        const args = { action: "create_string_parameter", pid: "acme", id, value: "tiger" };
        return callWith(env, () => odata(parameter(id, "tiger")), "sap_eic_manage_partner_directory", args);
      };
      const { text, structured } = await create("db_password");
      expect(text + structured).not.toContain("tiger");
      expect(JSON.parse(text)).toMatchObject({ Id: "db_password", Value: "[REDACTED]" });
      expect((await create("ADDRESS")).text).toContain("tiger");
    });

    it.each<[tool: string, args: (id: string) => Record<string, unknown>]>([
      ["sap_cpi_manage_partner_directory", (id) => ({ category: "parameters", action: "get", pid: "acme", id })],
      ["sap_eic_manage_partner_directory", (id) => ({ action: "get_string_parameter", pid: "acme", id })],
      ["sap_export_get", (id) => exported(`StringParameters(Pid='acme',Id='${id}')`)[1]],
    ])("are masked by their name when one is read by its key: %s", async (tool, args) => {
      const read = async (id: string) =>
        (await callWith(CHARACTERIZATION_ENV, () => odata(parameter(id, "tiger")), tool, args(id))).text;
      expect(await read("db_password")).toMatch(/"Value": ?"\[REDACTED\]"/);
      expect(await read("ADDRESS")).toMatch(/"Value": ?"tiger"/);
    });

    describe("come without their name, and nobody can tell what they are", () => {
      const typed = (type: string, more: object = {}) => ({
        __metadata: { id: "https://cpi.example.test/api/v1/…", type: `com.sap.hci.api.${type}` },
        ...more,
        Value: "tiger",
      });
      const [parameters, headers] = ["StringParameters", "MessageProcessingLogs('AG1')/CustomHeaderProperties"];
      const property = "MessageProcessingLogCustomHeaderProperty";
      const alone = { Value: "tiger" };
      /** The name stands in a field that is one for SAP's string parameters only. */
      const unnamed = { Id: "db_password", ...alone };
      it.each<[...Way, row: unknown]>([
        ["sap_eic_query_entities", { entity: "StringParameters", select: "Value" }, asList, [typed("StringParameter")]],
        [...exported(parameters, asList, { $select: "Value" }), [typed("StringParameter")]],
        [...exported(parameters, asList, { $select: "Pid,Value" }), [typed("StringParameter", { Pid: "acme" })]],
        [...exported("StringParameters(Pid='acme',Id='db_password')/Value"), alone],
        [...exported("StringParameters(Pid='acme',Id='db_password')/%56alue"), alone],
        [...exported("StringParameters(Pid='acme',Id='db_password')/Value/"), alone],
        [...exported("CustomTags('x')/Value"), alone],
        [
          ...exported("OAuth2ClientCredentials('x')", (rows) => ({ Name: "x", CustomParameters: { results: rows } }), {
            $expand: "CustomParameters",
          }),
          [typed("OAuth2ClientCredentialCustomParameters")],
        ],
        // SAP's own examples have no type, so the request is all that says what these are.
        ["sap_eic_query_entities", { entity: "StringParameters", select: "Value" }, asList, [alone]],
        ["sap_eic_query_entities", { entity: "StringParameters", select: "Id,Value" }, asList, [unnamed]],
        [
          "sap_eic_manage_partner_directory",
          { action: "list_string_parameters", select: "Id,Value" },
          asList,
          [unnamed],
        ],
        [...exported("Partners('acme')/StringParameters", asList, { $select: "Id,Value" }), [unnamed]],
        [
          "sap_eic_manage_component",
          { action: "runtime_parameters", componentId: "WORKER", parameterName: "PROXY_PASSWORD", select: "Value" },
          asList,
          { "@odata.type": "#com.sap.eic.api.RuntimeParameterString", ...alone },
        ],
        [
          "sap_eic_manage_component",
          { action: "runtime_parameters", componentId: "WORKER", select: "Value" },
          asList,
          [alone],
        ],
        [
          "sap_eic_query_entities",
          { entity: "Components", expand: "RuntimeParameters($select=Value)" },
          (rows) => [{ ID: "WORKER", RuntimeParameters: rows }],
          [{ "@odata.type": "#com.sap.eic.api.RuntimeParameterString", ...alone }],
        ],
        [...exported(headers, asList, { $select: "Value" }), [typed(property)]],
        [...exported(headers, asList, { $select: "Id,Value" }), [typed(property, { Id: "166" })]],
        [...exported("MessageProcessingLogCustomHeaderProperties('166')/Value"), alone],
        [...exported("TraceMessages(1L)/Properties", asList, { $select: "Value" }), [typed("TraceMessageProperty")]],
        [
          ...exported("MessageProcessingLogs('AG1')/AdapterAttributes", asList, { $select: "Value" }),
          [typed("MessageProcessingLogAdapterAttribute")],
        ],
        [...exported("MessageStoreEntryProperties(MessageId='e1',Name='Authorization')/Value"), alone],
        [
          "sap_export_get",
          {
            domain: "edge-integration-cell",
            path: "/local/api/eic/v1/Components/WORKER/RuntimeParameters/PROXY_PASSWORD/Value",
          },
          asList,
          { value: "tiger" },
        ],
      ])("%s %j", async (tool, args, answer, row) => {
        const read = (env: Record<string, string> = {}) =>
          callWith({ ...CHARACTERIZATION_ENV, ...env }, () => odata(answer(row)), tool, args);
        const { text, structured, isError } = await read();
        expect(isError, text).toBe(false);
        expect(text + structured).not.toContain("tiger");
        expect(text).toContain("[REDACTED]");
        expect((await read({ MCP_REDACT_SECRETS: "false" })).text).toContain("tiger");
      });
    });

    it("are shown if they are a file, also one that comes without its name", async () => {
      const file = { Value: "PHhzbDpzdHlsZXNoZWV0Lz4=" };
      const typedFile = { __metadata: { type: "com.sap.hci.api.BinaryParameter" }, ...file };
      const untyped = { Pid: "acme", Id: "token_mapping", ...file };
      for (const [[tool, args, answer], row] of [
        [exported("BinaryParameters(Pid='acme',Id='token_mapping')/Value"), file],
        [exported("BinaryParameters", asList, { $select: "Value" }), [typedFile]],
        [exported("BinaryParameters"), [{ Pid: "acme", Id: "token_mapping", ContentType: "xsl", ...file }]],
        // Without a type and without its content type, the request says that it is one.
        [exported("BinaryParameters", asList, { $select: "Pid,Id,Value" }), [untyped]],
        [
          ["sap_eic_manage_partner_directory", { action: "list_binary_parameters", select: "Pid,Id,Value" }, asList],
          [untyped],
        ],
      ] as Array<[Way, unknown]>) {
        const { text } = await callWith(CHARACTERIZATION_ENV, () => odata(answer(row)), tool, args);
        expect(text).toContain(file.Value);
      }
    });

    it("are masked in a resource and in the answer of an error as well", async () => {
      const rows = [
        { Name: "db_password", Value: "tiger" },
        { Name: "Days", Value: "30" },
      ];
      h = await connectHarness(CHARACTERIZATION_ENV);
      h.recorder.respondWith(() => Response.json({ value: [{ ID: "1", Parameters: rows }] }));
      const { contents } = await h.client.readResource({ uri: "sap://eic/jobs" });
      const masked = [{ Name: "db_password", Value: "[REDACTED]" }, rows[1]];
      expect(JSON.parse((contents[0] as { text: string }).text)).toEqual([{ ID: "1", Parameters: masked }]);
      await h.close();

      const refused = () => Response.json({ error: { code: "x", message: "Refused", rows } }, { status: 400 });
      const args = { messageGuid: "AG1", detail: "custom_headers" };
      const answer = await callWith(CHARACTERIZATION_ENV, refused, "sap_cpi_get_message_processing_logs", args);
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain(JSON.stringify(masked));
      expect(answer.text + answer.structured).not.toContain("tiger");
    });

    describe.each(KINDS)("$kind", ({ secret, shown, row, ways }) => {
      const secrets = secret.map((name, i) => row(name, `tiger-${i}`));
      // That nobody has set a value is worth knowing, and no secret.
      const others = [
        ...shown.map((name) => row(name, `value of ${name}`)),
        row("new_password", ""),
        row("token", null),
      ];

      it.each<Way>(ways)("have no value if the name is one of a secret: %s %j", async (...way) => {
        const field = "Value" in secrets[0]! ? "Value" : "value";
        const masked = secrets.map((one) => ({ ...one, [field]: "[REDACTED]" }));
        expect(await read(way, [...secrets, ...others])).toEqual([...masked, ...others]);
      });

      it.each<Way>(ways)("are as SAP has them with MCP_REDACT_SECRETS=false: %s %j", async (...way) => {
        const rows = [...secrets, ...others];
        expect(await read(way, rows, { MCP_REDACT_SECRETS: "false" })).toEqual(rows);
      });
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
