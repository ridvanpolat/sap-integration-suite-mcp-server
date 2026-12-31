/**
 * tests/domains/FlowDescription.test.ts
 *
 * sap_cpi_describe_integration_flow (docs/adr/0019): the facts about one flow from six places at SAP, its
 * channels from an untrusted archive, and secrets that must not come out of either.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { captureStderr } from "../support/capture-stderr.js";
import { closed, problemsOf } from "../support/structured-results.js";
import { zipOf, type ZipEntry } from "../support/zip.js";

const TOOL = "sap_cpi_describe_integration_flow";
const FLOW = "acme_orders";
const NOW = Date.UTC(2026, 0, 1);

// ---------------------------------------------------------------------------
// An exported flow
// ---------------------------------------------------------------------------

type Settings = Record<string, string>;

const property = ([key, value]: [string, string]) =>
  `<ifl:property><key>${key}</key><value>${value}</value></ifl:property>`;
const channel = (name: string, settings: Settings, from = "P1", to = "P3") =>
  `<bpmn2:messageFlow id="M_${name}" name="${name}" sourceRef="${from}" targetRef="${to}">` +
  `<bpmn2:extensionElements>${Object.entries(settings).map(property).join("")}</bpmn2:extensionElements></bpmn2:messageFlow>`;
/** Started by a message, with an exception subprocess that ends as `caught` says. */
const processes = (caught: string) =>
  `<bpmn2:process id="P3" name="Process"><bpmn2:startEvent><bpmn2:messageEventDefinition/></bpmn2:startEvent>` +
  `<bpmn2:subProcess id="S1" name="Exceptions"><bpmn2:startEvent><bpmn2:errorEventDefinition/></bpmn2:startEvent>` +
  `<bpmn2:endEvent><bpmn2:${caught}EventDefinition/></bpmn2:endEvent></bpmn2:subProcess></bpmn2:process>`;
const model = (...channels: string[]) =>
  `<?xml version="1.0" encoding="UTF-8"?><bpmn2:definitions xmlns:bpmn2="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:ifl="http:///com.sap.ifl.model/Ifl.xsd">` +
  `<bpmn2:collaboration id="C1"><bpmn2:participant id="P1" ifl:type="EndpointSender" name="SHOP"/>` +
  `<bpmn2:participant id="P2" ifl:type="EndpointRecevier" name="ERP"/><bpmn2:participant id="P3" ifl:type="IntegrationProcess" name="Process"/>` +
  `${channels.join("")}</bpmn2:collaboration>${processes("error")}</bpmn2:definitions>`;

const SENDER = channel("HTTPS_IN", {
  ComponentType: "HTTPS",
  direction: "Sender",
  urlPath: "/acme/orders",
  senderAuthType: "RoleBased",
  userRole: "ESBMessaging.send",
});
const receiver = (name: string, settings: Settings) =>
  channel(name, { direction: "Receiver", ...settings }, "P3", "P2");

const MODEL_PATH = "src/main/resources/scenarioflows/integrationflow/acme_orders.iflw";
const archive = (text: string, more: readonly ZipEntry[] = []) =>
  zipOf([
    { path: "META-INF/MANIFEST.MF", content: "Bundle-Version: 1.0.5\r\n" },
    { path: MODEL_PATH, content: text },
    ...more,
  ]);

// ---------------------------------------------------------------------------
// A tenant
// ---------------------------------------------------------------------------

const list = (...results: unknown[]) => Response.json({ d: { results } });
const entity = (d: unknown) => Response.json({ d });
const refused = (status: number) => Response.json({ error: { message: { value: "Refused" } } }, { status });
const zip = (bytes: Buffer) => new Response(new Uint8Array(bytes), { headers: { "content-type": "application/zip" } });
const parameter = (ParameterKey: string, ParameterValue: string) => ({
  ParameterKey,
  ParameterValue,
  DataType: "xsd:string",
  Description: null,
});

const TENANT = {
  artifact: () =>
    entity({
      Id: FLOW,
      Version: "1.0.5",
      PackageId: "acmeSales",
      Name: "Acme orders",
      CreatedBy: "jo@acme.example",
      ModifiedBy: "kim@acme.example",
    }),
  runtime: () =>
    entity({
      Id: FLOW,
      Version: "1.0.5",
      Status: "STARTED",
      DeployedBy: "jo@acme.example",
      DeployedOn: `/Date(${NOW - 3_600_000})/`,
    }),
  parameters: () => list(parameter("ERP_Host", "erp.acme.example"), parameter("ERP_Credential", "ERP_LOGON")),
  archive: () =>
    zip(
      archive(
        model(
          SENDER,
          receiver("ERP_OUT", {
            ComponentType: "HTTP",
            httpAddressWithoutQuery: "https://{{ERP_Host}}/orders/${header.id}",
            authenticationMethod: "Basic",
            credentialName: "{{ERP_Credential}}",
          }),
        ),
      ),
    ),
  endpoints: () =>
    list({
      Name: FLOW,
      Id: `${FLOW}$endpointAddress=acme/orders`,
      Title: "Acme orders",
      Protocol: "REST",
      EntryPoints: { results: [{ Name: FLOW, Url: "https://runtime.acme.example/http/acme/orders", Type: "PROD" }] },
    }),
  count: () => new Response("3", { headers: { "content-type": "text/plain" } }),
  messages: () => list({ MessageGuid: "AG1", LogLevel: "INFO" }, { MessageGuid: "AG2", LogLevel: "INFO" }),
  headers: () => list({ Name: "OrderNumber" }, { Name: "Country" }),
  logging: () => refused(501),
} satisfies Record<string, () => Response>;
type Answers = Partial<Record<keyof typeof TENANT, () => Response>>;

function partOf(url: URL): keyof typeof TENANT {
  const path = decodeURIComponent(url.pathname);
  if (path.endsWith("/Configurations")) return "parameters";
  if (path.endsWith("/$value")) return "archive";
  if (path.includes("/IntegrationDesigntimeArtifacts(")) return "artifact";
  if (path.includes("/IntegrationRuntimeArtifacts(")) return "runtime";
  if (path.endsWith("/ServiceEndpoints")) return "endpoints";
  if (path.endsWith("/$count")) return "count";
  if (path.endsWith("/CustomHeaderProperties")) return "headers";
  return path.endsWith("/MessageProcessingLogs") ? "messages" : "logging";
}

let h: ConnectedHarness;

beforeEach(() => void captureStderr());
afterEach(async () => {
  await h.close();
});

async function connect(answers: Answers = {}, env: Record<string, string> = {}) {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env });
  freezeNondeterminism();
  h.recorder.respondWith(({ url }) => ({ ...TENANT, ...answers })[partOf(url)]());
}

interface Structured {
  item: {
    deployed?: boolean;
    content_hash?: string;
    endpoints?: unknown[];
    started_by?: string[];
    channels?: Array<{ direction?: string; untrusted: Record<string, string> }>;
    exception_subprocesses?: Array<{ process: string; ends_with: string[]; untrusted: Record<string, string> }>;
    parameters?: Array<{ masked: boolean; untrusted: Record<string, string> }>;
    custom_headers?: unknown[];
    latest_messages?: unknown;
    messages_per_day?: unknown[];
    untrusted: Record<string, string>;
  };
  basis: { notes: string[] };
  error_code?: string;
}

async function describeFlow(args: Record<string, unknown> = {}) {
  const schema = (await h.client.listTools()).tools.find(({ name }) => name === TOOL)?.outputSchema;
  const result = await h.client.callTool({ name: TOOL, arguments: { integrationFlowId: FLOW, ...args } });
  // As it arrives at a client: without fields that hold `undefined`.
  const structured = JSON.parse(JSON.stringify(result.structuredContent)) as Structured;
  expect(problemsOf(closed(schema as Record<string, unknown>), structured)).toBeUndefined();
  return { structured, item: structured.item, text: textOf(result), isError: result.isError === true };
}

/** The channels of a flow whose model has these. */
async function channelsOf(channels: string[], parameters: unknown[] = []) {
  await connect({ archive: () => zip(archive(model(...channels))), parameters: () => list(...parameters) });
  const { item, text } = await describeFlow();
  return { channels: (item.channels ?? []).map(({ untrusted }) => untrusted), text };
}

const requests = () =>
  h.recorder.calls.map(({ url }) => decodeURIComponent(new URL(url).pathname + new URL(url).search));

// ---------------------------------------------------------------------------

describe("the description", () => {
  it("puts the facts about a flow together", async () => {
    await connect();
    const { structured } = await describeFlow();
    expect(structured).toMatchObject({
      item: {
        deployed: true,
        deployment_status: "STARTED",
        deployed_at: "2025-12-31T23:00:00.000Z",
        content_hash_format: "content-hash/v1",
        started_by: ["message"],
        endpoints: [
          {
            protocol: "REST",
            untrusted: { title: "Acme orders", url: "https://runtime.acme.example/http/acme/orders" },
          },
        ],
        channels: [
          {
            direction: "sender",
            untrusted: {
              adapter: "HTTPS",
              name: "HTTPS_IN",
              system: "SHOP",
              address: "/acme/orders",
              auth_method: "RoleBased",
            },
          },
          {
            direction: "receiver",
            untrusted: {
              adapter: "HTTP",
              name: "ERP_OUT",
              system: "ERP",
              address: "https://erp.acme.example/orders/${header.id}",
              auth_method: "Basic",
              credential_alias: "ERP_LOGON",
            },
          },
        ],
        exception_subprocesses: [
          { process: "main", ends_with: ["error"], untrusted: { name: "Exceptions", process_name: "Process" } },
        ],
        parameters: [
          { masked: false, untrusted: { name: "ERP_Host", value: "erp.acme.example", type: "xsd:string" } },
          { masked: false, untrusted: { name: "ERP_Credential", value: "ERP_LOGON", type: "xsd:string" } },
        ],
        custom_headers: [{ untrusted: { name: "Country" } }, { untrusted: { name: "OrderNumber" } }],
        untrusted: {
          id: FLOW,
          name: "Acme orders",
          package_id: "acmeSales",
          saved_version: "1.0.5",
          deployed_version: "1.0.5",
        },
      },
    });
    expect(structured.basis).toEqual({ log_levels: ["INFO"], external_logging: "not_available" });
    expect(structured.item.content_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(structured.item.messages_per_day).toEqual(
      ["2025-12-26", "2025-12-27", "2025-12-28", "2025-12-29", "2025-12-30", "2025-12-31", "2026-01-01"].map((day) => ({
        day,
        messages: 3,
      })),
    );
  });

  it("says the same in the text, and names nobody", async () => {
    await connect();
    const { text, structured } = await describeFlow();
    const said = JSON.parse(text) as Record<string, unknown>;
    expect(said).toMatchObject({
      integrationFlow: FLOW,
      packageId: "acmeSales",
      savedVersion: "1.0.5",
      deployment: { status: "STARTED", version: "1.0.5" },
      contentHash: { format: "content-hash/v1", value: structured.item.content_hash },
      startedBy: ["message"],
      exceptionSubprocesses: [{ name: "Exceptions", process: "main", processName: "Process", endsWith: ["error"] }],
      customHeaders: ["Country", "OrderNumber"],
    });
    expect(text + JSON.stringify(structured)).not.toMatch(/@acme\.example/);
  });

  it("says in both forms when COMPLETED doesn't mean that there was no error", async () => {
    const caught = model(SENDER).replace(processes("error"), processes("message"));
    await connect({ archive: () => zip(archive(caught)) });
    const { item, structured, text } = await describeFlow();
    const notes = [expect.stringMatching(/^An exception subprocess .* can be COMPLETED although there was an error/)];
    expect(item.exception_subprocesses).toMatchObject([{ ends_with: ["normal"] }]);
    expect(structured.basis.notes).toEqual(notes);
    expect(JSON.parse(text)).toMatchObject({ exceptionSubprocesses: [{ endsWith: ["normal"] }], basis: { notes } });
  });

  it("asks SAP for the names of custom headers and not for their values", async () => {
    await connect({ headers: () => list({ Name: "OrderNumber", Value: "4711" }) });
    const { text } = await describeFlow();
    expect(requests().filter((request) => request.includes("/CustomHeaderProperties"))).toEqual([
      "/api/v1/MessageProcessingLogs('AG1')/CustomHeaderProperties?$select=Name",
      "/api/v1/MessageProcessingLogs('AG2')/CustomHeaderProperties?$select=Name",
    ]);
    expect(text).not.toContain("4711");
  });

  it("says how many of the latest messages had an application message ID, and shows none", async () => {
    const ids = ["PO-4711", null, "", undefined, 7];
    const messages = Array.from({ length: 100 }, (_, n) => ({
      MessageGuid: `AG${n}`,
      ApplicationMessageId: ids[n % 5],
    }));
    await connect({ messages: () => list(...messages) });
    const { item, text } = await describeFlow();
    expect(item.latest_messages).toEqual({ read: 100, with_application_message_id: 20 });
    expect(JSON.parse(text)).toMatchObject({ latestMessages: { read: 100, withApplicationMessageId: 20 } });
    expect(text + JSON.stringify(item)).not.toContain("4711");
    // It takes no request of its own, and custom headers are still read from the latest five.
    const lists = requests().filter((url) => url.includes("/MessageProcessingLogs?"));
    expect(lists).toEqual([expect.stringContaining("$top=100&")]);
    expect(requests().filter((url) => url.includes("/CustomHeaderProperties?"))).toHaveLength(5);
  });

  it("reads the version that was asked for, and says when another one is deployed", async () => {
    await connect({ runtime: () => entity({ Status: "STARTED", Version: "1.0.9" }) });
    const { structured } = await describeFlow({ version: "1.0.5" });
    expect(requests().filter((request) => request.includes("Designtime"))).toEqual([
      "/api/v1/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='1.0.5')",
      expect.stringMatching(/Version='1\.0\.5'\)\/Configurations/),
      "/api/v1/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='1.0.5')/$value",
    ]);
    expect(structured.basis.notes[0]).toMatch(/deployed version isn't the described one/);
  });

  it("describes a flow that isn't deployed and never ran", async () => {
    await connect({
      runtime: () => refused(404),
      endpoints: () => list(),
      messages: () => list(),
      count: () => new Response("0", { headers: { "content-type": "text/plain" } }),
    });
    const { item, structured, text } = await describeFlow();
    expect(item).toMatchObject({ deployed: false, endpoints: [], custom_headers: [] });
    expect(item.latest_messages).toEqual({ read: 0, with_application_message_id: 0 });
    expect(JSON.parse(text)).toMatchObject({ deployment: { status: "NOT_DEPLOYED" } });
    expect(structured.basis.notes).toEqual([expect.stringMatching(/holds no message/)]);
  });
});

describe("a part that SAP doesn't give", () => {
  it.each<[string, Answers, RegExp, string]>([
    [
      "the role for messages is missing",
      { count: () => refused(403) },
      /Messages .*lacks a role.*MonitoringDataRead/,
      "messages_per_day",
    ],
    ["the role for deployments is missing", { runtime: () => refused(403) }, /Deployment: .*lacks a role/, "deployed"],
    [
      "the parameters are refused",
      { parameters: () => refused(403) },
      /Parameters: .*WorkspacePackagesRead/,
      "parameters",
    ],
    [
      "the package can't be downloaded",
      { archive: () => refused(400) },
      /^Content hash, channels, start events and exception subprocesses: .*status 400/,
      "content_hash",
    ],
    [
      "the tenant has no list of endpoints",
      { endpoints: () => refused(501) },
      /Endpoints: .*doesn't offer/,
      "endpoints",
    ],
  ])("is named, and the others are shown: %s", async (_what, answers, note, missing) => {
    await connect(answers);
    const { structured, item, isError } = await describeFlow();
    expect(isError).toBe(false);
    expect(structured.basis.notes).toEqual([expect.stringMatching(note)]);
    expect(item).not.toHaveProperty(missing);
    expect(item.untrusted["package_id"]).toBe("acmeSales");
  });

  it("keeps parameters by name in the channels when SAP refuses their values", async () => {
    await connect({ parameters: () => refused(403) });
    const { item } = await describeFlow();
    expect(item.channels?.[1]?.untrusted).toMatchObject({
      address: "https://{{ERP_Host}}/orders/${header.id}",
      credential_alias: "{{ERP_Credential}}",
    });
  });

  it.each<[string, Answers, string]>([
    ["there is no such flow", { artifact: () => refused(404) }, "UPSTREAM_NOT_FOUND"],
    ["SAP has a failure that can pass", { endpoints: () => refused(500) }, "UPSTREAM_ERROR"],
  ])("fails the call when %s", async (_what, answers, code) => {
    await connect(answers, { SAP_RETRY_MAX_ATTEMPTS: "1" });
    const { structured, isError } = await describeFlow();
    expect(isError).toBe(true);
    expect(structured.error_code).toBe(code);
  });
});

describe("channels", () => {
  it("knows the settings of the adapters", async () => {
    const { channels } = await channelsOf([
      receiver("SFTP", {
        ComponentType: "SFTP",
        host: "files.acme.example",
        path: "/in",
        authentication: "user_password",
        credential_name: "FILES",
        privateKeyAlias: "files_key",
      }),
      receiver("ODATA", {
        ComponentType: "HCIOData",
        address: "https://erp.acme.example/odata",
        resourcePath: "Orders",
        authenticationMethod: "Basic",
        alias: "ERP_LOGON",
      }),
      receiver("MAIL", {
        ComponentType: "Mail",
        server: "smtp.acme.example:587",
        auth: "loginPlain",
        user: "MAIL_LOGON",
      }),
      receiver("JMS", { ComponentType: "JMS", QueueName_outbound: "acme.orders" }),
      receiver("XI", {
        ComponentType: "XI",
        Address: "https://po.acme.example",
        AuthenticationType: "Basic",
        BasicAuthCredentialName: "PO_LOGON",
      }),
    ]);
    expect(channels).toEqual([
      {
        adapter: "SFTP",
        name: "SFTP",
        system: "ERP",
        address: "files.acme.example",
        path: "/in",
        auth_method: "user_password",
        credential_alias: "FILES",
        key_alias: "files_key",
      },
      {
        adapter: "HCIOData",
        name: "ODATA",
        system: "ERP",
        address: "https://erp.acme.example/odata",
        path: "Orders",
        auth_method: "Basic",
        credential_alias: "ERP_LOGON",
      },
      {
        adapter: "Mail",
        name: "MAIL",
        system: "ERP",
        address: "smtp.acme.example:587",
        auth_method: "loginPlain",
        credential_alias: "MAIL_LOGON",
      },
      { adapter: "JMS", name: "JMS", system: "ERP", queue: "acme.orders" },
      {
        adapter: "XI",
        name: "XI",
        system: "ERP",
        address: "https://po.acme.example",
        auth_method: "Basic",
        credential_alias: "PO_LOGON",
      },
    ]);
  });

  it("shows nothing of settings that it doesn't know", async () => {
    const { channels, text } = await channelsOf([
      receiver("PARTNER", {
        ComponentType: "AcmeAdapter",
        login: "hunter2",
        user: "hunter2",
        alias: "hunter2",
        firstUriPart: "x:hunter2@y",
      }),
    ]);
    expect(channels).toEqual([{ adapter: "AcmeAdapter", name: "PARTNER", system: "ERP" }]);
    expect(text).not.toContain("hunter2");
  });

  it.each(["constructor", "__proto__", "toString"])("takes %s for the name of an adapter", async (adapter) => {
    const { channels } = await channelsOf([receiver("X", { ComponentType: adapter })]);
    expect(channels).toEqual([{ adapter, name: "X", system: "ERP" }]);
  });

  it("stays quick and small when a flow repeats long parameters", async () => {
    const setting = "{{a}}".repeat(20_000);
    const hostile = (n: number) => receiver(`C${n}`, { ComponentType: "HTTP", address: setting, path: setting });
    const start = performance.now();
    const { channels } = await channelsOf(
      Array.from({ length: 50 }, (_, n) => hostile(n)),
      [parameter("a", "http://a?".repeat(20_000))],
    );
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(channels).toHaveLength(50);
    expect(Math.max(...channels.map(({ address }) => address?.length ?? 0))).toBeLessThan(600);
  });

  it("shows the first 500 channels and says so", async () => {
    await connect({ archive: () => zip(archive(model(SENDER.repeat(501)))) });
    const { item, structured } = await describeFlow();
    expect(item.channels).toHaveLength(500);
    expect(structured.basis.notes).toEqual(["The flow has 501 channels. The first 500 are shown."]);
  });

  it("puts in the values of parameters only until there is more than it shows", async () => {
    // With all of them, the setting would be longer than any text can be.
    const setting = receiver("X", { ComponentType: "HTTP", address: "{{a}}".repeat(300_000) });
    const { channels } = await channelsOf([setting], [parameter("a", "x".repeat(2_000))]);
    expect(channels[0]?.["address"]).toBe(`${"x".repeat(500)}… [truncated]`);
  });

  it("puts in the values of parameters, and leaves every other brace as it is", async () => {
    const address = (text: string) => receiver("X", { ComponentType: "HTTP", address: text });
    const texts = [
      "{{Host}}/a",
      "{{{Host}}}",
      "{Host}",
      "{{}}",
      "{{",
      "{{{{Host}}{{Port}}",
      "{{Host}",
      "{{None}}{{No}}",
    ];
    const { channels } = await channelsOf(texts.map(address), [
      parameter("Host", "erp.acme.example"),
      parameter("Port", "{{Host}}"),
      parameter("", "of a parameter without a name"),
      parameter("None", ""),
    ]);
    expect(channels.map((channel) => channel["address"])).toEqual([
      "erp.acme.example/a",
      "{erp.acme.example}",
      "{Host}",
      "{{}}",
      "{{",
      "{{erp.acme.example{{Host}}",
      "{{Host}",
      "{{None}}{{No}}",
    ]);
  });

  it("leaves out a credential that isn't used", async () => {
    const { channels } = await channelsOf([
      receiver("HTTP", {
        ComponentType: "HTTP",
        authenticationMethod: "None",
        credentialName: "OLD",
        privateKeyAlias: "old",
      }),
    ]);
    expect(channels).toEqual([{ adapter: "HTTP", name: "HTTP", system: "ERP", auth_method: "None" }]);
  });
});

describe("secrets", () => {
  it("masks parameters by their name and by the form of their value", async () => {
    await connect({
      parameters: () =>
        list(
          parameter("SFTP_Password_DEV", "hunter2"),
          parameter("ApiKey", "hunter2"),
          parameter("Header", "Basic am86aHVudGVyMg=="),
          parameter("Target", "https://jo:hunter2@erp.acme.example/?key=hunter2"),
          parameter("Token_URL", "https://login.acme.example/oauth"),
          parameter("Password_Empty", ""),
          { ParameterKey: 7 },
        ),
    });
    const { item, text } = await describeFlow();
    expect(item.parameters?.map(({ masked, untrusted: { name, value } }) => [name, value, masked])).toEqual([
      ["SFTP_Password_DEV", "[REDACTED]", true],
      ["ApiKey", "[REDACTED]", true],
      ["Header", "Basic [REDACTED]", true],
      ["Target", "https://…@erp.acme.example/?…", true],
      ["Token_URL", "https://login.acme.example/oauth", false],
      ["Password_Empty", undefined, false],
    ]);
    expect(text).not.toMatch(/hunter2|am86/);
  });

  it("shows what other results mask by its name alone, because each value was looked at", async () => {
    await connect({
      parameters: () =>
        list(
          parameter("Authorization", "None"),
          parameter("Receiver_Authorization", "Basic am86aHVudGVyMg=="),
          parameter("Private_Key", "acme_signing"),
          parameter("Credentials", "ERP_LOGON"),
        ),
    });
    const { item, text } = await describeFlow();
    expect(item.parameters?.map(({ masked, untrusted: { name, value } }) => [name, value, masked])).toEqual([
      ["Authorization", "None", false],
      ["Receiver_Authorization", "Basic [REDACTED]", true],
      ["Private_Key", "acme_signing", false],
      ["Credentials", "ERP_LOGON", false],
    ]);
    expect(text).toContain("acme_signing");
  });

  it("masks them in a channel that uses them, also with the redaction switched off", async () => {
    await connect(
      {
        parameters: () => list(parameter("Secret", "hunter2"), parameter("Login", "jo:hunter2")),
        archive: () =>
          zip(
            archive(
              model(
                receiver("A", {
                  ComponentType: "HTTP",
                  httpAddressWithoutQuery: "https://erp.acme.example/{{Secret}}",
                }),
                receiver("B", { ComponentType: "SOAP", address: "https://{{Login}}@erp.acme.example/{{Unknown}}" }),
              ),
            ),
          ),
      },
      { MCP_REDACT_SECRETS: "false" },
    );
    const { item, text, structured } = await describeFlow();
    expect(item.channels?.map(({ untrusted }) => untrusted["address"])).toEqual([
      "https://erp.acme.example/[REDACTED]",
      "https://…@erp.acme.example/{{Unknown}}",
    ]);
    // "Login" says nothing about a secret, and "jo:hunter2" has no form that does: this is what masking can't find.
    expect(item.parameters?.[1]?.untrusted["value"]).toBe("jo:hunter2");
    expect(JSON.stringify(structured.item.channels)).not.toContain("hunter2");
    expect(text).toContain("[REDACTED]");
  });

  it("shows no part of a credential, wherever a long value is cut", async () => {
    const url = "https://svc:hunter2@mq.acme.example";
    const long = "n".repeat(480);
    const at = Array.from({ length: 45 }, (_, n) => n);
    const values = [
      // A cut at 500 characters goes through one of these.
      ...at.map((n) => `https://${"h".repeat(n + 1)}.example,${`${url},`.repeat(15)}`),
      // Only 2,000 characters are read, and a long token before the end of them brings it into view.
      ...at.map((n) => `token=${"a".repeat(1_950 + n)} ${url}`),
      `token=${"a".repeat(1_200)} ${"-".repeat(300)} https://svc:hunter2${"x".repeat(480)}@mq.acme.example`,
      `password="${"hunter2 ".repeat(300)}"`,
    ];
    // A short value in the place of a long name does the same.
    const settings = at.map((n) => `${`{{${long}}}`.repeat(4)}${"-".repeat(28 + n)} ${url}`);
    const addresses = [...values, ...values.map((_, n) => `{{P${n}}}`), ...settings];
    const { channels, text } = await channelsOf(
      addresses.map((address, n) => receiver(`C${n}`, { ComponentType: "HTTP", address })),
      [...values.map((value, n) => parameter(`P${n}`, value)), parameter(long, "x")],
    );
    expect(channels).toHaveLength(addresses.length);
    expect(channels.filter(({ address }) => !address || address.includes("hunt"))).toEqual([]);
    expect(text).not.toContain("hunt");
  });

  it("cuts a long value", async () => {
    await connect({ parameters: () => list(parameter("Mapping", "x".repeat(9_000))) });
    const { item } = await describeFlow();
    expect(item.parameters?.[0]?.untrusted["value"]).toBe(`${"x".repeat(500)}… [truncated]`);
  });
});

describe("an archive that isn't as it should be", () => {
  const good = model(SENDER);
  it.each<[string, Buffer, RegExp, boolean]>([
    ["no archive", Buffer.from("<html>Service unavailable, try again</html>"), /can't be read \(not a ZIP/, false],
    ["no model", zipOf([{ path: "a.txt", content: "a" }]), /has no model/, true],
    [
      "a document type",
      archive(`<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><a>&x;</a>`),
      /a document type/,
      true,
    ],
    ["a model with no end", archive(good.slice(0, -5)), /can't be read \(no|can't be read \(an/, true],
    [
      "a model in another encoding",
      zipOf([{ path: MODEL_PATH, content: Buffer.from(good, "utf16le") }]),
      /can't be read/,
      true,
    ],
    ["a name with a line break", archive(good, [{ path: "a\nb" }]), /No content hash: .*control character/, false],
    [
      "a file that grows",
      archive(good, [{ path: "b", content: Buffer.alloc(9_999_999), declares: { bytes: 9 } }]),
      /size it declares/,
      false,
    ],
  ])("costs its part of the result only: %s", async (_what, bytes, note, hashed) => {
    await connect({ archive: () => zip(bytes) });
    const { item, structured, isError } = await describeFlow();
    expect(isError).toBe(false);
    expect(structured.basis.notes).toEqual([expect.stringMatching(note)]);
    expect(item.content_hash !== undefined).toBe(hashed);
    expect(item.untrusted["name"]).toBe("Acme orders");
  });

  it("has the same hash whenever Java saved its parameters", async () => {
    const hashes = [];
    for (const date of ["#Sun Dec 22 13:40:35 UTC 2019", "#Thu Dec 25 08:00:00 UTC 2025"]) {
      const saved = archive(good, [{ path: "src/main/resources/parameters.prop", content: `${date}\nHost=erp\n` }]);
      await connect({ archive: () => zip(saved) });
      hashes.push((await describeFlow()).item.content_hash);
      await h.close();
    }
    expect(hashes[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes[1]).toBe(hashes[0]);
  });
});
