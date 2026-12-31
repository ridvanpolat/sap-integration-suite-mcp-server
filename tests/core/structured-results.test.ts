/**
 * tests/core/structured-results.test.ts
 *
 * ADR 0016: `structuredContent` of every tool, for the cases of the characterization and conformance
 * tests, against the schemas a client can read; and what MCP_STRUCTURED_RESULTS changes.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  textOf,
  type ConnectedHarness,
  type StubResponder,
} from "../characterization/harness.js";
import { generateCases, MANUAL_CASES, type ListedTool } from "../characterization/cases.js";
import { EXTRA_CASES } from "../conformance/cases.js";
import { captureStderr, type CapturedStderr } from "../support/capture-stderr.js";
import { closed, ENVELOPE, problemsOf, STRICT_ENVELOPE, trustedPart } from "../support/structured-results.js";
import { parseEnvConfig } from "../../src/config/env.js";
import { longestPage } from "../../src/core/tool-results.js";
import { DEFAULT_TOOL_POLICY, defineTool } from "../../src/core/tools.js";

const DECLARED = [
  "sap_cpi_check_artifact",
  "sap_cpi_check_expiring_security_material",
  "sap_cpi_describe_integration_flow",
  "sap_cpi_find_messages_by_business_key",
  "sap_cpi_get_inbound_access_log",
  "sap_cpi_get_process_health",
  "sap_cpi_list_ended_messages",
  "sap_cpi_list_recent_changes",
  "sap_cpi_manage_designtime_artifact",
  "sap_cpi_manage_messaging_queues",
  "sap_cpi_read_artifact_content",
  "sap_cpi_summarize_failures",
  "sap_plan_change",
];

const NAMES = { MCP_CUSTOMER: "acme", MCP_TENANT: "acme-prod", MCP_LANDSCAPE: "prod" };
const SOURCE = { customer: "acme", tenant: "acme-prod", landscape: "prod" };

let h: ConnectedHarness | undefined;
let stderr: CapturedStderr;

beforeAll(() => {
  stderr = captureStderr();
});

afterAll(() => stderr.restore());

afterEach(async () => {
  await h?.close();
  h = undefined;
});

async function start(env: Record<string, string> = {}, answer?: StubResponder) {
  h = await connectHarness({ ...CHARACTERIZATION_ENV, ...NAMES, ...env });
  freezeNondeterminism();
  h.recorder.respondWith(answer);
  return h.client;
}

interface Answer {
  readonly id: string;
  readonly tool: string;
  readonly text: string;
  readonly isError: boolean;
  readonly structured?: Record<string, unknown>;
}

/** Runs all cases of all tools and returns the answers. */
async function runAll(mode: string): Promise<{ answers: Answer[]; schemas: Map<string, Record<string, unknown>> }> {
  const client = await start({ MCP_STRUCTURED_RESULTS: mode });
  const { tools } = await client.listTools();
  const answers: Answer[] = [];
  for (const call of [...generateCases(tools as unknown as ListedTool[]), ...MANUAL_CASES, ...EXTRA_CASES]) {
    h!.recorder.respondWith("answer" in call ? call.answer : undefined);
    const result = await client.callTool({ name: call.tool, arguments: call.args });
    answers.push({
      id: call.id,
      tool: call.tool,
      text: textOf(result),
      isError: result.isError === true,
      structured: result.structuredContent as Record<string, unknown> | undefined,
    });
  }
  const declared = tools.flatMap((tool) => (tool.outputSchema ? [[tool.name, tool.outputSchema] as const] : []));
  return { answers, schemas: new Map(declared) };
}

describe("every structured result validates against its schema", () => {
  let all: Awaited<ReturnType<typeof runAll>>;

  beforeAll(async () => {
    all = await runAll("all");
    await h?.close();
    h = undefined;
  }, 60_000);

  it("in the envelope of all tools", () => {
    const structured = all.answers.filter((answer) => answer.structured);
    expect(structured.length).toBeGreaterThan(400);
    for (const { id, structured: content } of structured) {
      expect(problemsOf(STRICT_ENVELOPE, content), id).toBeUndefined();
      expect(content?.["source"], id).toEqual(SOURCE);
    }
  });

  it("in the schema that the tool declares, without an undeclared field", () => {
    expect([...all.schemas.keys()].sort()).toEqual(DECLARED);
    const strict = new Map([...all.schemas].map(([name, schema]) => [name, closed(schema)]));
    const seen = new Set<string>();
    for (const { id, tool, structured, isError } of all.answers) {
      const schema = strict.get(tool);
      if (!schema) continue;
      expect(problemsOf(schema, structured), id).toBeUndefined();
      seen.add(`${tool} ${isError ? "error" : "success"}`);
    }
    // Each has succeeded in at least one case; what they do with SAP's errors is tested below.
    expect(DECLARED.filter((name) => !seen.has(`${name} success`))).toEqual([]);
  });

  it("with only the files of the export tool left out", () => {
    const without = all.answers.filter((answer) => !answer.structured);
    expect(new Set(without.map((answer) => answer.tool))).toEqual(new Set(["sap_export_get"]));
    expect(without.every((answer) => !answer.isError)).toBe(true);
  });

  it("and says the same as the text: an error is one in both, with the same code", () => {
    const codes = all.answers
      .filter((answer) => answer.isError)
      .map(({ id, text, structured }) => {
        const code = /^\[([A-Z_]+)\] /.exec(text)?.[1];
        expect(structured?.["error_code"], id).toBe(code);
        const message = structured?.["message"] ?? (structured?.["untrusted"] as { message?: string })?.message;
        expect(`[${code}] ${message as string}`, id).toBe(text);
        return code;
      });
    expect(codes.length).toBeGreaterThan(10);
  });
});

describe("a schema that finds what is wrong", () => {
  const good = { source: {}, items: [{ untrusted: { Id: "P1" } }], page: { truncated: false, returned: 1 } };

  it.each([
    ["an undeclared field", { ...good, extra: 1 }],
    ["no source", { items: [], page: { truncated: false, returned: 0 } }],
    ["a list without a page", { source: {}, items: [] }],
    ["a landscape of its own", { ...good, source: { landscape: "qa" } }],
    ["an undeclared field in the page", { ...good, page: { truncated: false, returned: 1, more: true } }],
    ["a result that is an error too", { ...good, error_code: "INTERNAL_ERROR", retryable: false, message: "x" }],
    ["an error without a message", { source: {}, error_code: "INTERNAL_ERROR", retryable: false }],
  ])("%s", (_name, value) => {
    expect(problemsOf(STRICT_ENVELOPE, good)).toBeUndefined();
    expect(problemsOf(STRICT_ENVELOPE, value)).toBeDefined();
  });

  it("while the published one allows fields that a release adds", () => {
    expect(problemsOf(ENVELOPE, { ...good, extra: 1 })).toBeUndefined();
  });
});

describe("MCP_STRUCTURED_RESULTS", () => {
  const packages: StubResponder = () => Response.json({ d: { results: [{ Id: "P1", Name: "Orders" }] } });
  const query = (client: Awaited<ReturnType<typeof start>>, args: Record<string, unknown> = {}) =>
    client.callTool({ name: "sap_cpi_query_entities", arguments: { entity: "IntegrationPackages", ...args } });

  it("gives the declared tools and every error a structured form by default", async () => {
    const client = await start({}, packages);
    const { tools } = await client.listTools();
    expect(
      tools
        .filter((tool) => tool.outputSchema)
        .map((tool) => tool.name)
        .sort(),
    ).toEqual(DECLARED);

    expect(await query(client)).not.toHaveProperty("structuredContent");
    const failed = await client.callTool({
      name: "sap_cpi_manage_runtime_artifact",
      arguments: { action: "get_status" },
    });
    expect(failed.isError).toBe(true);
    expect(failed.structuredContent).toEqual({
      source: SOURCE,
      error_code: "INVALID_REQUEST",
      retryable: false,
      message: "artifactId is required for action: get_status",
    });
  });

  it("gives arguments that don't fit the input schema a code, and leaves their text as it was", async () => {
    for (const mode of ["declared", "off"]) {
      const client = await start({ MCP_STRUCTURED_RESULTS: mode });
      const failed = await client.callTool({ name: "sap_cpi_manage_package", arguments: { action: "nope" } });
      const text =
        'Input validation error: Invalid arguments for tool sap_cpi_manage_package: action: Invalid option: expected one of "get"|"create"|"update"|"delete"|"list_artifacts", packageId: Invalid input: expected string, received undefined';
      expect(failed.isError).toBe(true);
      expect(textOf(failed)).toBe(text);
      const structured = {
        source: SOURCE,
        error_code: "INVALID_REQUEST",
        retryable: false,
        untrusted: { message: text },
      };
      expect(failed.structuredContent).toEqual(mode === "off" ? undefined : structured);
      expect(h!.recorder.calls).toEqual([]);
      await h!.close();
    }
    h = undefined;
  });

  it("gives the rows of every other tool in one shape with `all`, and doesn't change the list of tools", async () => {
    const listed = (await (await start({}, packages)).listTools()).tools;
    await h!.close();
    const client = await start({ MCP_STRUCTURED_RESULTS: "all" }, packages);
    expect((await client.listTools()).tools).toEqual(listed);
    expect((await query(client)).structuredContent).toEqual({
      source: SOURCE,
      items: [{ untrusted: { Id: "P1", Name: "Orders" } }],
      page: { truncated: false, returned: 1 },
    });
  });

  it("wraps one thing, and a result that is no object", async () => {
    const client = await start({ MCP_STRUCTURED_RESULTS: "all" }, ({ url }) =>
      url.pathname.includes("IntegrationPackages(") ? Response.json({ d: { Id: "P1" } }) : undefined,
    );
    const one = await client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "get", packageId: "P1" },
    });
    expect(one.structuredContent).toEqual({ source: SOURCE, item: { untrusted: { Id: "P1" } } });

    h!.recorder.respondWith(() => new Response("12", { headers: { "content-type": "text/plain" } }));
    const count = await client.callTool({
      name: "sap_eic_manage_component",
      arguments: { action: "count_pods", componentId: "c1" },
    });
    expect(count.isError, textOf(count)).toBe(false);
    expect(count.structuredContent).toMatchObject({ item: { untrusted: { value: expect.anything() } } });
  });

  it("has nothing structured with `off`, and the text is the same in every mode", async () => {
    const texts: string[][] = [];
    for (const mode of ["off", "declared", "all"]) {
      const { answers, schemas } = await runAll(mode);
      await h!.close();
      if (mode === "off") {
        expect(schemas.size).toBe(0);
        expect(answers.filter((answer) => answer.structured)).toEqual([]);
      }
      texts.push(answers.map((answer) => `${answer.id}\n${answer.text}`));
    }
    h = undefined;
    expect(texts[0]!.length).toBeGreaterThan(400);
    expect(texts[1]).toEqual(texts[0]);
    expect(texts[2]).toEqual(texts[0]);
  }, 60_000);

  it("rejects another value at the start", () => {
    expect(() => parseEnvConfig({ MCP_STRUCTURED_RESULTS: "some" })).toThrow(/structuredResults/);
    expect(parseEnvConfig({ MCP_STRUCTURED_RESULTS: "" }).structuredResults).toBe("declared");
  });
});

describe("the page of a list", () => {
  const rows =
    (count: number, more: object = {}): StubResponder =>
    () =>
      Response.json({ d: { results: Array.from({ length: count }, (_, i) => ({ Id: `P${i}` })), ...more } });
  const page = async (args: Record<string, unknown>) => {
    const { structuredContent } = await h!.client.callTool({
      name: "sap_cpi_query_entities",
      arguments: { entity: "IntegrationPackages", ...args },
    });
    return (structuredContent as { page: unknown }).page;
  };

  it("names the arguments of the next page when SAP or the server cut the list", async () => {
    await start({ MCP_STRUCTURED_RESULTS: "all", SAP_MAX_RESULTS: "20" }, rows(30));
    expect(await page({ skip: 40 })).toEqual({ truncated: true, returned: 20, next: { skip: 60 } });

    h!.recorder.respondWith(rows(10, { __next: "https://cpi.example.test/api/v1/X?$skiptoken=10" }));
    expect(await page({})).toEqual({ truncated: true, returned: 10, next: { skip: 10 } });
    // A cursor and an offset can't be combined.
    expect(await page({ skiptoken: "10" })).toEqual({ truncated: true, returned: 10 });
  });

  it("gives the number of matches when the caller asks SAP to count", async () => {
    await start({ MCP_STRUCTURED_RESULTS: "all" }, rows(5, { __count: "12" }));
    expect(await page({ top: 5, inlinecount: "allpages" })).toEqual({
      truncated: true,
      returned: 5,
      total: 12,
      next: { skip: 5 },
    });
    expect(await page({ top: 5, skip: 7, inlinecount: "allpages" })).toEqual({
      truncated: false,
      returned: 5,
      total: 12,
    });
  });

  it("ignores a count that is no number", async () => {
    await start({ MCP_STRUCTURED_RESULTS: "all" }, rows(1, { __count: "many" }));
    expect(await page({ inlinecount: "allpages" })).toEqual({ truncated: false, returned: 1 });
  });
});

describe("a page that goes on with a cursor", () => {
  const definition = defineTool({
    name: "acme_list",
    description: "Lists something",
    access: { level: "read" },
    inputSchema: {},
    identifiers: {},
    handler: (_args, ctx) => Promise.resolve(ctx.ok({})),
  });
  /** Room for a few entries of about 100 bytes. */
  const policy = { ...DEFAULT_TOOL_POLICY, maxResultBytes: 2000 };
  const pageOf = (count: number) => {
    const items = Array.from({ length: count }, (_, id) => ({ id, text: "x".repeat(id % 3 === 0 ? 150 : 50) }));
    return { data: { items }, structured: { items, next: { cursor: String(count) } } };
  };
  const bytes = (count: number) => Buffer.byteLength(JSON.stringify(pageOf(count).data, null, 2));

  it("has as many entries as there is room for, and the cursor of the last of them", () => {
    const asked: number[] = [];
    const { structured } = longestPage(definition, {}, policy, (most) => {
      asked.push(most);
      return pageOf(Math.min(most, 300));
    });
    const { length } = structured.items;
    expect(structured.next).toEqual({ cursor: String(length) });
    expect([bytes(length) <= 2000, bytes(length + 2) <= 2000]).toEqual([true, false]);
    expect(asked.length).toBeLessThan(6);
  });

  it("is an error if it doesn't get shorter, and no loop without an end", () => {
    expect(() => longestPage(definition, {}, policy, () => pageOf(300))).toThrow("A page with 300 entries was made");
  });
});

describe("source", () => {
  it("has the host of the tenant when no names are set, and no invented ones", async () => {
    await start({ MCP_CUSTOMER: "", MCP_TENANT: "", MCP_LANDSCAPE: "" });
    const { structuredContent } = await h!.client.callTool({
      name: "sap_cpi_manage_package",
      arguments: { action: "get" },
    });
    expect(trustedPart(structuredContent)).toMatchObject({ source: { tenant: "cpi.example.test" } });
    expect(Object.keys((JSON.parse(JSON.stringify(structuredContent)) as { source: object }).source)).toEqual([
      "tenant",
    ]);
  });
});
