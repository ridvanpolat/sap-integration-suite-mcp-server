/**
 * tests/regression/example-results.test.ts
 *
 * The files in schemas/tool-result/examples: calls of five tools with their structured results, for whoever writes a
 * program that calls them. They are what the tools answer to a simulated SAP, so they change with the tools:
 * `npx vitest run tests/regression/example-results.test.ts -u` writes them again.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "prettier";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { HOUR, NOW, runs, sapError, sapMessageLog, type Run } from "../support/sap-message-log.js";
import { closed, problemsOf } from "../support/structured-results.js";
import { zipOf } from "../support/zip.js";

const EXAMPLES = fileURLToPath(new URL("../../schemas/tool-result/examples", import.meta.url));
const ENVELOPE = new URL("../../schemas/tool-result/v1.json", import.meta.url);

// ---------------------------------------------------------------------------
// The integration flows of a fictional customer
// ---------------------------------------------------------------------------

type Settings = Readonly<Record<string, string>>;

const property = ([key, value]: [string, string]) =>
  `<ifl:property><key>${key}</key><value>${value}</value></ifl:property>`;
const settingsOf = (settings: Settings) =>
  `<bpmn2:extensionElements>${Object.entries(settings).map(property).join("")}</bpmn2:extensionElements>`;
const channel = (name: string, [from, to]: readonly [string, string], settings: Settings) =>
  `<bpmn2:messageFlow id="M_${name}" name="${name}" sourceRef="${from}" targetRef="${to}">${settingsOf(settings)}</bpmn2:messageFlow>`;

/** An integration flow with one process. */
const modelOf = (flow: { systems: Settings; channels: string[]; start: string; caught?: string }) =>
  `<?xml version="1.0" encoding="UTF-8"?><bpmn2:definitions xmlns:bpmn2="http://www.omg.org/spec/BPMN/20100524/MODEL" xmlns:ifl="http:///com.sap.ifl.model/Ifl.xsd">` +
  `<bpmn2:collaboration id="C1">${Object.entries(flow.systems)
    .map(([id, name]) => `<bpmn2:participant id="${id}" name="${name}"/>`)
    .join("")}${flow.channels.join("")}</bpmn2:collaboration>` +
  `<bpmn2:process id="P1" name="Integration Process"><bpmn2:startEvent><bpmn2:${flow.start}EventDefinition/></bpmn2:startEvent>` +
  (flow.caught
    ? `<bpmn2:subProcess id="S1" name="Exception Subprocess 1"><bpmn2:startEvent><bpmn2:errorEventDefinition/></bpmn2:startEvent>` +
      `<bpmn2:endEvent><bpmn2:${flow.caught}EventDefinition/></bpmn2:endEvent></bpmn2:subProcess>`
    : "") +
  `</bpmn2:process></bpmn2:definitions>`;

interface Flow {
  readonly name: string;
  readonly version: string;
  readonly deployed: boolean;
  readonly model: string;
  readonly parameters: Settings;
  readonly endpoint?: string;
}

/** Somebody externalized it. No example shows it. */
const PASSWORD = "invented";

const FLOWS: Readonly<Record<string, Flow>> = {
  acme_orders: {
    name: "Orders to ERP",
    version: "1.0.5",
    deployed: true,
    endpoint: "/acme/orders",
    parameters: { ERP_Host: "erp.acme.example", ERP_Credential: "ERP_LOGON", Shop_Password: PASSWORD },
    model: modelOf({
      systems: { S1: "Shop", R1: "ERP" },
      channels: [
        channel("HTTPS", ["S1", "P1"], {
          ComponentType: "HTTPS",
          direction: "Sender",
          urlPath: "/acme/orders",
          senderAuthType: "RoleBased",
        }),
        channel("HTTP", ["P1", "R1"], {
          ComponentType: "HTTP",
          direction: "Receiver",
          httpAddressWithoutQuery: "https://{{ERP_Host}}/orders",
          authenticationMethod: "Basic",
          credentialName: "{{ERP_Credential}}",
        }),
      ],
      start: "message",
      caught: "error",
    }),
  },
  acme_invoices: {
    name: "Invoices from archive",
    version: "1.2.0",
    deployed: true,
    parameters: { Archive_Host: "sftp.acme.example" },
    model: modelOf({
      systems: { R1: "Archive" },
      channels: [
        channel("SFTP", ["P1", "R1"], {
          ComponentType: "SFTP",
          direction: "Receiver",
          host: "{{Archive_Host}}",
          path: "/invoices",
          authentication: "public_key",
          credential_name: "ARCHIVE_USER",
          privateKeyAlias: "acme_archive",
        }),
      ],
      start: "timer",
      caught: "message",
    }),
  },
  acme_returns: {
    name: "Returns to ERP",
    version: "0.9.0",
    deployed: false,
    parameters: {},
    model: modelOf({
      systems: { S1: "Shop" },
      channels: [
        channel("JMS", ["S1", "P1"], { ComponentType: "JMS", direction: "Sender", QueueName_inbound: "acme_returns" }),
      ],
      start: "message",
    }),
  },
  // Two interfaces share it.
  acme_router: {
    name: "Router",
    version: "2.1.0",
    deployed: true,
    parameters: {},
    model: modelOf({
      systems: { S1: "Queue" },
      channels: [
        channel("JMS", ["S1", "P1"], { ComponentType: "JMS", direction: "Sender", QueueName_inbound: "acme_router" }),
      ],
      start: "message",
    }),
  },
};

const UNAVAILABLE =
  "org.apache.camel.component.ahc.AhcOperationFailedException: HTTP operation failed invoking https://erp.acme.example/orders with statusCode: 503, The MPL ID for the failed message is : ";
/** As long as those of SAP. */
const guid = (name: string, n: number) => `AG${name.padEnd(20, "-")}${String(n).padStart(6, "0")}`;
const numbered = (name: string, list: readonly Run[]) => list.map((run, n) => ({ ...run, guid: guid(name, n + 1) }));

/** So many messages on each of the five days before yesterday, the earliest day first. */
const daysBefore = (counts: readonly number[], run: Omit<Run, "guid" | "hoursAgo"> = {}): Run[] =>
  counts.flatMap((count, day) =>
    Array.from({ length: count }, (_, n) => ({ ...run, guid: "", hoursAgo: 24 * (6 - day) - 0.1 - (23 * n) / count })),
  );

/** What an integration flow wrote into the log about its messages. */
const FROM_SHOP = { sender: "SHOP", receiver: "ERP", messageType: "Orders" };
const TO_BANK = { sender: "ERP", receiver: "BANK", messageType: "Payments" };

const RUNS: readonly Run[] = [
  // A hundred orders in the morning, and none has got through since: twenty failed in the last hour.
  ...numbered(
    "Orders",
    Array.from({ length: 100 }, (_, n) => ({
      ...FROM_SHOP,
      guid: "",
      hoursAgo: 20 - n / 12,
      orderNumber: `PO-${4600 + n}`,
    })),
  ),
  ...numbered(
    "OrdersFailed",
    Array.from({ length: 20 }, (_, n) => ({
      ...FROM_SHOP,
      guid: "",
      status: "FAILED",
      hoursAgo: (58 - n * 3) / 60,
      orderNumber: `PO-${4711 - 19 + n}`,
      ...(n === 17 && { correlationId: "AGacme-correlation-000000002", predecessor: guid("Shop", 2) }),
      ...(n === 19 && { correlationId: "AGacme-correlation-000000001", predecessor: guid("Shop", 1) }),
      error: n === 18 ? "java.net.SocketTimeoutException: Read timed out" : UNAVAILABLE + guid("OrdersFailed", n + 1),
    })),
  ),
  ...numbered("OrdersWaiting", runs(5, { status: "PROCESSING", hoursAgo: 20.5, ranMs: null })),
  ...numbered("OrdersBefore", daysBefore([118, 31, 0, 124, 131])),
  // What the shop sent, one integration flow earlier: it called the one of the orders.
  ...numbered("Shop", [
    { guid: "", flow: "acme_shop", correlationId: "AGacme-correlation-000000001", hoursAgo: 2 / 60, ranMs: 850 },
    { guid: "", flow: "acme_shop", correlationId: "AGacme-correlation-000000002", hoursAgo: 7.01 / 60, ranMs: 1400 },
  ]),
  ...numbered(
    "Invoices",
    Array.from({ length: 48 }, (_, n) => ({ guid: "", flow: "acme_invoices", hoursAgo: 23.75 - n / 2, ranMs: 4_200 })),
  ),
  // A week old. SAP tried them for a day, until the flow was undeployed, and they are still in its queue.
  ...numbered(
    "Returns",
    [170, 169, 167.5].map((hoursAgo, n) => ({
      guid: "",
      flow: "acme_returns",
      status: "RETRY",
      hoursAgo,
      ranMs: (hoursAgo - 144) * HOUR,
      error: UNAVAILABLE + guid("Returns", n + 1),
    })),
  ),
  // Of the two interfaces of this flow, the payments get through and the orders have failed for two hours.
  ...numbered(
    "Payments",
    runs(40, { ...TO_BANK, flow: "acme_router", hoursAgo: 0.5, headers: { Interface: "PAYMENTS" } }),
  ),
  ...numbered(
    "RouterOrders",
    Array.from({ length: 36 }, (_, n) => ({
      ...FROM_SHOP,
      guid: "",
      flow: "acme_router",
      hoursAgo: 12 - n / 3.2,
      orderNumber: `PO-${8100 + n}`,
      headers: { Interface: "ORDERS" },
      ...(n >= 30 && { status: "FAILED", error: UNAVAILABLE + guid("RouterOrders", n + 1) }),
    })),
  ),
  ...numbered("InvoicesBefore", daysBefore([48, 48, 48, 48, 48], { flow: "acme_invoices", ranMs: 4_200 })),
];

const json = (d: unknown) => Response.json({ d });
const list = (results: readonly unknown[]) => json({ results });

/** The tenant: the message log of the runs, and what the description of a flow reads besides. */
function tenant(): StubResponder {
  const log = sapMessageLog({
    runs: RUNS.map((run) => ({
      ...run,
      headers: {
        ...run.headers,
        ...(run.guid.startsWith("AGOrders") && { Country: "DE", OrderNumber: "PO-1000" }),
        ...(run.orderNumber && { OrderNumber: run.orderNumber }),
      },
    })),
  });
  return (request) => {
    const path = decodeURIComponent(request.url.pathname);
    const [, id = ""] = /Artifacts\((?:Id=)?'([^']+)'/.exec(path) ?? [];
    const flow = FLOWS[id];
    if (path.endsWith("/ServiceEndpoints")) {
      const [name = "", { endpoint = "" } = {}] =
        Object.entries(FLOWS).find(([known, { endpoint: at }]) => at && request.url.search.includes(known)) ?? [];
      const url = `https://acme-test.it-cpi001-rt.cfapps.eu10.example/http${endpoint}`;
      return list(
        name ? [{ Name: name, Id: name, Title: name, Protocol: "REST", EntryPoints: { results: [{ Url: url }] } }] : [],
      );
    }
    if (!id) return log(request);
    if (!flow) return sapError(404, "Not found");
    if (path.includes("/IntegrationRuntimeArtifacts(")) {
      const facts = { Id: id, Version: flow.version, Type: "INTEGRATION_FLOW", Status: "STARTED" };
      return flow.deployed ? json({ ...facts, DeployedOn: `/Date(${NOW - 200 * HOUR})/` }) : sapError(404, "Not found");
    }
    if (path.endsWith("/Configurations")) {
      const rows = Object.entries(flow.parameters);
      return list(
        rows.map(([ParameterKey, ParameterValue]) => ({ ParameterKey, ParameterValue, DataType: "xsd:string" })),
      );
    }
    if (path.endsWith("/$value")) {
      const model = `src/main/resources/scenarioflows/integrationflow/${id}.iflw`;
      return new Response(new Uint8Array(zipOf([{ path: model, content: flow.model }])));
    }
    return json({ Id: id, Name: flow.name, Version: flow.version, PackageId: "acme" });
  };
}

// ---------------------------------------------------------------------------
// The examples
// ---------------------------------------------------------------------------

const HEALTH = "sap_cpi_get_process_health";
const FAILURES = "sap_cpi_summarize_failures";
const FLOW = "sap_cpi_describe_integration_flow";
const MESSAGES = "sap_cpi_find_messages_by_business_key";
const ENDED = "sap_cpi_list_ended_messages";

type Arguments = Record<string, unknown>;
const EACH_PAGE = { top: 4, headerNames: ["OrderNumber"], errorTexts: 2 };
const FIRST_PAGE = { from: "2025-12-31T23:40:00Z", ...EACH_PAGE };
/** With the cursor from the result of the first page, as a program would send it. */
const lastPage = async (): Promise<Arguments> => {
  const { structuredContent } = await h.client.callTool({ name: ENDED, arguments: FIRST_PAGE });
  return { ...(structuredContent as { page: { next: Arguments } }).page.next, ...EACH_PAGE };
};

/** What the call is about, the tool and its arguments. */
const CALLS: ReadonlyArray<[string, string, Arguments | (() => Promise<Arguments>)]> = [
  ...[
    ["flow-without-errors", "acme_invoices"],
    ["flow-with-errors", "acme_orders"],
    ["flow-not-deployed", "acme_returns"],
  ].flatMap(([about = "", integrationFlowId]) =>
    [HEALTH, FAILURES, FLOW].map((tool): [string, string, Arguments] => [about, tool, { integrationFlowId }]),
  ),
  ["document-found", MESSAGES, { key: "PO-4711", includeRelated: true }],
  ["document-not-found", MESSAGES, { key: "PO-4712", includeRelated: true }],
  [
    "one-of-two-interfaces",
    HEALTH,
    { integrationFlowId: "acme_router", messageFilter: { customHeader: { name: "Interface", value: "ORDERS" } } },
  ],
  [
    "one-of-two-interfaces",
    FAILURES,
    { integrationFlowId: "acme_router", messageFilter: { sender: "SHOP", receiver: "ERP" } },
  ],
  ["one-of-two-interfaces", MESSAGES, { key: "PO-8135", messageFilter: { applicationMessageType: "Orders" } }],
  ["messages-first-page", ENDED, FIRST_PAGE],
  ["messages-last-page", ENDED, lastPage],
];

let h: ConnectedHarness;
const schemas = new Map<string, Record<string, unknown>>();
const envelope = JSON.parse(readFileSync(ENVELOPE, "utf8")) as Record<string, unknown>;

beforeAll(async () => {
  h = await connectHarness({
    ...CHARACTERIZATION_ENV,
    MCP_CUSTOMER: "acme",
    MCP_TENANT: "acme-test",
    MCP_LANDSCAPE: "test",
  });
  for (const { name, outputSchema } of (await h.client.listTools()).tools)
    schemas.set(name, closed(outputSchema ?? {}));
});
beforeEach(freezeNondeterminism);
afterAll(() => h.close());

describe("the example results", () => {
  it.each(CALLS)("%s: %s", async (about, tool, given) => {
    h.recorder.respondWith(tenant());
    const args = typeof given === "function" ? await given() : given;
    const { structuredContent, isError } = await h.client.callTool({ name: tool, arguments: args });
    expect(isError, JSON.stringify(structuredContent)).toBe(false);
    expect(problemsOf(schemas.get(tool) ?? {}, structuredContent)).toBeUndefined();
    expect(problemsOf(envelope, structuredContent)).toBeUndefined();
    const example = JSON.stringify({ tool, arguments: args, structuredContent }, null, 2);
    expect(example).not.toContain(PASSWORD);
    const file = path.join(EXAMPLES, about, `${tool}.json`);
    await expect(await format(example, { parser: "json", printWidth: 120 })).toMatchFileSnapshot(file);
  });

  it("are the only files of their kind", () => {
    const files = readdirSync(EXAMPLES, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".json"));
    const known = CALLS.map(([about, tool]) => path.join(about, `${tool}.json`));
    expect(files.filter((name) => !known.includes(name))).toEqual([]);
  });
});
