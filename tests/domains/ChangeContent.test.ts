/**
 * tests/domains/ChangeContent.test.ts
 *
 * sap_cpi_change_artifact_content (docs/adr/0023): one change per call, of an artifact in a package that may be changed,
 * and only if the caller has read the content that is there. The stand-in for SAP carries the changes out.
 */

import * as fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { contentHash, fileHash } from "../../src/core/content-hash.js";
import { connectAudited, type Audited } from "../support/audit-records.js";
import { flowWith, SapArtifacts, type Files, type StoredArtifact } from "../support/sap-artifacts.js";
import { sapError } from "../support/sap-message-log.js";
import { closed, problemsOf, trustedPart } from "../support/structured-results.js";
import { documentedRequests } from "../support/tool-reference.js";

const TOOL = "sap_cpi_change_artifact_content";
const FLOW = "Integration acme_orders";
const SCRIPT = "src/main/resources/script/enrich.groovy";
const MODEL = "src/main/resources/scenarioflows/integrationflow/acme_orders.iflw";
const MANIFEST = "META-INF/MANIFEST.MF";
const SECRET = "acme4711";
const ACTIVE = "(Id='acme_orders',Version='active')";

const FILES: Files = {
  [SCRIPT]: "def a = 1\nreturn a\n",
  [MODEL]: "<model/>",
  "src/main/resources/xsd/order item.xsd": "<schema/>",
  "src/main/resources/wsdl/order.xsd": "<schema/>",
  "src/main/resources/lib/helper.jar": Buffer.from([0x50, 0x4b, 3, 4, 0xff]),
  "src/main/resources/json/order.json": "{}",
};

interface Changed {
  readonly item: {
    readonly action: string;
    readonly content_hash: string | null;
    readonly previous_content_hash?: string;
    readonly changed_files?: ReadonlyArray<{
      readonly change: string;
      readonly bytes?: number;
      readonly sha256?: string;
      readonly untrusted: { readonly path: string };
    }>;
    readonly notes?: readonly string[];
    readonly untrusted: Readonly<Record<string, string>>;
  };
}

let s: Audited;
let sap: SapArtifacts;
/** What the tool declares, without room for a field that it doesn't. */
let schema: Record<string, unknown>;

const CHANGES = {
  MCP_ALLOW_CONTENT_WRITES: "true",
  MCP_WRITE_PACKAGES: "acme,acme_test",
  MCP_LANDSCAPE: "dev",
  MCP_APPROVAL: "off",
  MCP_ALLOWED_TOOLS: `${TOOL},sap_plan_change`,
};

beforeAll(async () => {
  s = await connectAudited({ env: CHANGES });
  const { tools } = await s.client.listTools();
  schema = closed(tools.find(({ name }) => name === TOOL)?.outputSchema ?? {});
});
afterAll(() => s.close());

function has(artifacts: Record<string, StoredArtifact>) {
  sap = new SapArtifacts(artifacts);
  s.recorder.respondWith(sap.respond);
}
/** Later than any change of the test before, which SAP perhaps doesn't show yet. */
const realNow = performance.now.bind(performance);
let hours = 0;
const waited = (ms: number) => {
  const later = performance.now() + ms - realNow();
  vi.spyOn(performance, "now").mockImplementation(() => realNow() + later);
};

beforeEach(() => {
  waited(++hours * 3_600_000);
  has({ [FLOW]: flowWith({ ...FILES }) });
  s.recorder.calls.length = 0;
  s.output.text = "";
  s.log.length = 0;
});

const hashOf = (files: Files) =>
  contentHash(Object.entries(files).map(([path, content]) => ({ path, content: Buffer.from(content as string) })));
/** Of the artifact as SAP has it. */
const current = (key = FLOW) => hashOf(sap.artifacts[key]?.files ?? {});

const HASH_FREE = new Set(["create"]);
/** Sends a call that names the content as it is, unless it says something else. */
const send = (args: Record<string, unknown>, tool = TOOL) => {
  const whole = {
    artifactType: "integration_flow",
    artifactId: "acme_orders",
    ...(!HASH_FREE.has(String(args["action"])) && { expectedContentHash: current() }),
    ...args,
  };
  return s.call(tool, tool === TOOL ? whole : { tool: TOOL, arguments: whole });
};

async function change(args: Record<string, unknown>) {
  const { isError, content, structuredContent } = await send(args);
  const text = content.map((part) => part.text ?? "").join("\n");
  expect(isError ?? false, text).toBe(false);
  expect(problemsOf(schema, structuredContent)).toBeUndefined();
  const { item } = JSON.parse(JSON.stringify(structuredContent)) as Changed;
  return { item, text, files: item.changed_files?.map(({ change: kind, untrusted }) => `${kind} ${untrusted.path}`) };
}

async function refusal(args: Record<string, unknown>): Promise<string> {
  const { isError, content } = await send(args);
  const text = content.map((part) => part.text ?? "").join("\n");
  expect(isError, text).toBe(true);
  return text;
}

const requests = () =>
  s.recorder.calls
    .filter(({ kind }) => kind === "api")
    .map(({ method, url }) => `${method} ${decodeURIComponent(new URL(url).pathname).replace("/api/v1/", "")}`);
const base64 = (text: string) => Buffer.from(text).toString("base64");

// ---------------------------------------------------------------------------
// The six actions
// ---------------------------------------------------------------------------

describe("what SAP gets", () => {
  const saved = `IntegrationDesigntimeArtifacts${ACTIVE}`;

  it("replace_resource: the whole text, for the file that is named", async () => {
    const before = current();
    const { item, files } = await change({ action: "replace_resource", path: SCRIPT, content: "return 2\n" });
    expect(sap.changes).toEqual([
      {
        method: "PUT",
        path: `${saved}/$links/Resources(Name='enrich.groovy',ResourceType='groovy')`,
        body: { ResourceContent: base64("return 2\n") },
      },
    ]);
    expect(files).toEqual([`changed ${SCRIPT}`]);
    // Names that people have given stand apart.
    expect(JSON.stringify(trustedPart(item))).not.toMatch(/acme|enrich/);
    expect(item).toEqual({
      action: "replace_resource",
      artifact_type: "integration_flow",
      content_hash: current(),
      content_hash_format: "content-hash/v1",
      previous_content_hash: before,
      changed_files: [
        {
          change: "changed",
          bytes: 9,
          sha256: fileHash({ path: SCRIPT, content: Buffer.from("return 2\n") }),
          untrusted: { path: SCRIPT },
        },
      ],
      untrusted: { package_id: "acme", artifact_id: "acme_orders", path: SCRIPT },
    });
    expect(current()).not.toBe(before);
    expect(requests()).toEqual([
      `GET ${saved}`,
      `GET ${saved}/$value`,
      `PUT ${saved}/$links/Resources(Name='enrich.groovy',ResourceType='groovy')`,
      `GET ${saved}/$value`,
    ]);
  });

  it("add_resource: a new file with its type", async () => {
    const { item, files } = await change({ action: "add_resource", fileName: "check.gsh", content: "return 1\n" });
    expect(sap.changes).toEqual([
      {
        method: "POST",
        path: `${saved}/Resources`,
        body: { Name: "check.gsh", ResourceType: "groovy", ResourceContent: base64("return 1\n") },
      },
    ]);
    expect(files).toEqual(["added src/main/resources/script/check.gsh"]);
    expect(item.notes).toBeUndefined();
    expect(item.untrusted).toEqual({ package_id: "acme", artifact_id: "acme_orders", file_name: "check.gsh" });
  });

  it("delete_resource: the name of the file", async () => {
    const { item, files } = await change({ action: "delete_resource", path: "src/main/resources/xsd/order item.xsd" });
    expect(sap.changes).toEqual([
      { method: "DELETE", path: `${saved}/$links/Resources(Name='order item.xsd',ResourceType='xsd')` },
    ]);
    expect(files).toEqual(["removed src/main/resources/xsd/order item.xsd"]);
    expect(item.content_hash).toBe(current());
  });

  it.each([
    ["replace_resource", { content: "<schema a='1'/>" }, "changed"],
    ["delete_resource", {}, "removed"],
  ])("%s says so when a schema belongs to a WSDL file", async (action, more, kind) => {
    const path = "src/main/resources/wsdl/order.xsd";
    const { files } = await change({ action, path, ...more });
    expect(sap.changes[0]?.path).toBe(
      `${saved}/$links/Resources(Name='order.xsd',ResourceType='xsd')?ReferencedResourceType=wsdl`,
    );
    expect(files).toEqual([`${kind} ${path}`]);
  });

  it("goes by the folder and not by the name of the schema", async () => {
    has({ [FLOW]: flowWith({ "src/main/resources/xsd/order.wsdl.xsd": "<schema/>" }) });
    await change({ action: "delete_resource", path: "src/main/resources/xsd/order.wsdl.xsd" });
    expect(sap.changes[0]?.path).toBe(`${saved}/$links/Resources(Name='order.wsdl.xsd',ResourceType='xsd')`);
  });

  it("set_parameter: the new value", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { "Order's limit": "10" } }) });
    const { item, files } = await change({ action: "set_parameter", parameter: "Order's limit", value: "20" });
    expect(sap.changes).toEqual([
      { method: "PUT", path: `${saved}/$links/Configurations('Order''s limit')`, body: { ParameterValue: "20" } },
    ]);
    expect(files).toEqual(["added src/main/resources/parameters.prop"]);
    expect(item.untrusted).toEqual({
      package_id: "acme",
      artifact_id: "acme_orders",
      parameter: "Order's limit",
    });
    expect(item.notes).toBeUndefined();
  });

  it("set_parameter can empty a parameter", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme" } }) });
    await change({ action: "set_parameter", parameter: "host", value: "" });
    expect(sap.artifacts[FLOW]?.parameters).toEqual({ host: "" });
  });

  it("save_version: the number", async () => {
    const { item, files } = await change({ action: "save_version", newVersion: "1.0.8" });
    expect(sap.changes).toEqual([
      { method: "POST", path: "IntegrationDesigntimeArtifactSaveAsVersion?Id='acme_orders'&SaveAsVersion='1.0.8'" },
    ]);
    expect(files).toEqual([`changed ${MANIFEST}`]);
    expect(item.untrusted).toEqual({ package_id: "acme", artifact_id: "acme_orders", new_version: "1.0.8" });
    expect(item.notes).toBeUndefined();
  });

  it("create: name, ID and package, and nothing else", async () => {
    const { item, files } = await change({ action: "create", artifactId: "acme_new", packageId: "acme_test" });
    expect(sap.changes).toEqual([
      {
        method: "POST",
        path: "IntegrationDesigntimeArtifacts",
        body: { Name: "acme_new", Id: "acme_new", PackageId: "acme_test" },
      },
    ]);
    expect(item).toEqual({
      action: "create",
      artifact_type: "integration_flow",
      content_hash: current("Integration acme_new"),
      content_hash_format: "content-hash/v1",
      untrusted: { package_id: "acme_test", artifact_id: "acme_new" },
    });
    expect(files).toBeUndefined();
    await change({ action: "create", artifactId: "acme_2", packageId: "acme", name: "Orders - second try" });
    expect(sap.changes[1]?.body).toEqual({ Name: "Orders - second try", Id: "acme_2", PackageId: "acme" });
  });

  it("works for script collections, with SAP's operations for them", async () => {
    const key = "ScriptCollection acme_scripts";
    has({ [key]: flowWith({ "src/main/resources/script/a.js": "var a" }) });
    const collection = { artifactType: "script_collection", artifactId: "acme_scripts" };
    const next = () => ({ ...collection, expectedContentHash: current(key) });
    const at = "ScriptCollectionDesigntimeArtifacts(Id='acme_scripts',Version='active')";
    await change({ ...next(), action: "add_resource", fileName: "b.groovy", content: "return 1" });
    await change({ ...next(), action: "replace_resource", path: "src/main/resources/script/a.js", content: "var b" });
    await change({ ...next(), action: "delete_resource", path: "src/main/resources/script/a.js" });
    await change({ ...next(), action: "save_version", newVersion: "2.0.0" });
    await change({ ...collection, action: "create", artifactId: "acme_more", packageId: "acme" });
    expect(sap.changes.map(({ method, path }) => `${method} ${path}`)).toEqual([
      `POST ${at}/Resources`,
      `PUT ${at}/$links/Resources(Name='a.js',ResourceType='js')`,
      `DELETE ${at}/$links/Resources(Name='a.js',ResourceType='js')`,
      "POST ScriptCollectionDesigntimeArtifactSaveAsVersion?Id='acme_scripts'&SaveAsVersion='2.0.0'",
      "POST ScriptCollectionDesigntimeArtifacts",
    ]);
    expect(Object.keys(sap.artifacts[key]?.files ?? {})).toEqual([MANIFEST, "src/main/resources/script/b.groovy"]);
  });

  it("sends as many requests as docs/tools.md says", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme" } }) });
    const documented = documentedRequests(TOOL);
    const counted: Record<string, number> = {};
    for (const args of [
      { action: "create", artifactId: "acme_new", packageId: "acme" },
      { action: "add_resource", fileName: "a.js", content: "var a" },
      { action: "replace_resource", path: SCRIPT, content: "return 2" },
      { action: "delete_resource", path: SCRIPT },
      { action: "save_version", newVersion: "1.0.8" },
      { action: "set_parameter", parameter: "host", value: "globex" },
    ]) {
      s.recorder.calls.length = 0;
      await change(args);
      counted[args.action] = requests().length;
    }
    const { "In addition, for a parameter whose new value isn't in the content of the artifact": more, ...usual } =
      documented;
    expect(more).toBe("1");
    const said = Object.entries(usual).flatMap(([actions, count]) =>
      [...actions.matchAll(/`(\w+)`/g)].map(([, action = ""]) => [action, Number(count)] as const),
    );
    expect(Object.fromEntries(said)).toEqual(counted);
  });
});

// ---------------------------------------------------------------------------
// What is refused
// ---------------------------------------------------------------------------

describe("without a request to SAP", () => {
  it.each<[string, Record<string, unknown>, string]>([
    ["create without a package", { action: "create" }, "packageId is required for create"],
    ["add_resource without a name", { action: "add_resource", content: "a" }, "fileName is required"],
    ["add_resource without a text", { action: "add_resource", fileName: "a.js" }, "content is required"],
    ["replace_resource without a path", { action: "replace_resource", content: "a" }, "path is required"],
    ["replace_resource without a text", { action: "replace_resource", path: SCRIPT }, "content is required"],
    ["delete_resource without a path", { action: "delete_resource" }, "path is required"],
    ["set_parameter without a name", { action: "set_parameter", value: "1" }, "parameter is required"],
    ["set_parameter without a value", { action: "set_parameter", parameter: "host" }, "value is required"],
    ["save_version without a number", { action: "save_version" }, "newVersion is required"],
    [
      "a parameter of a script collection",
      { action: "set_parameter", artifactType: "script_collection", parameter: "host", value: "a" },
      "Only integration flows",
    ],
    [
      "a parameter whose name speaks of a secret",
      { action: "set_parameter", parameter: "SFTP_Password", value: SECRET },
      "speaks of a secret",
    ],
    [
      "a value that has a secret in it",
      { action: "set_parameter", parameter: "address", value: `https://acme:${SECRET}@sap.example.test` },
      "This value has something in it that this server masks",
    ],
    [
      "a value that is an address with a query, in which a key can be",
      { action: "set_parameter", parameter: "address", value: "https://sap.example.test/orders?page=1" },
      "such as a password or the query of an address",
    ],
    [
      "a value with a character that nobody sees",
      { action: "set_parameter", parameter: "host", value: "acme\u200b" },
      "U+200B",
    ],
  ])("%s", async (_what, args, said) => {
    const text = await refusal(args);
    expect(text).toContain("[INVALID_REQUEST]");
    expect(text).toContain(said);
    expect(text).not.toContain(SECRET);
    expect(s.recorder.calls).toEqual([]);
  });

  it.each(["add_resource", "replace_resource", "delete_resource", "set_parameter", "save_version"])(
    "%s of an artifact that the caller hasn't read",
    async (action) => {
      const args = {
        path: SCRIPT,
        fileName: "a.js",
        content: "var a",
        parameter: "host",
        value: "a",
        newVersion: "1.0.8",
      };
      const text = await refusal({ ...args, action, expectedContentHash: undefined });
      expect(text).toContain(`expectedContentHash is required for ${action}`);
      expect(s.recorder.calls).toEqual([]);
    },
  );

  it("a package for a new artifact that may not be changed", async () => {
    const text = await refusal({ action: "create", artifactId: "acme_new", packageId: "globex" });
    expect(text).toContain("[FORBIDDEN_BY_PROFILE]");
    expect(s.recorder.calls).toEqual([]);
  });

  it.each(["1acme", "acme orders", "acme.", "acme/orders", "acmé", ""])("the ID %j", async (artifactId) => {
    await refusal({ action: "create", artifactId, packageId: "acme", name: "Orders" });
    expect(s.recorder.calls).toEqual([]);
  });

  it.each(["1st", "Orders.", "Orders/2", "Bestellungen für Acme"])("the name %j", async (name) => {
    const text = await refusal({ action: "create", artifactId: "acme_new", packageId: "acme", name });
    expect(text).toContain("starts with a letter");
    expect(s.recorder.calls).toEqual([]);
  });
});

describe("without a change", () => {
  /** Nothing but reading has happened. */
  const nothingChanged = () => {
    expect(sap.changes).toEqual([]);
    expect(s.recorder.calls.filter(({ method }) => method !== "GET" && method !== "POST")).toEqual([]);
  };
  const EACH = [
    { action: "add_resource", fileName: "a.js", content: "var a" },
    { action: "replace_resource", path: SCRIPT, content: "return 2" },
    { action: "delete_resource", path: SCRIPT },
    { action: "set_parameter", parameter: "host", value: "globex" },
    { action: "save_version", newVersion: "1.0.8" },
  ];

  it.each(["acme_tes", "acme_test2", "ACME", "Acme_test", "acm", "acme,acme_test", "acme.", "xacme"])(
    "an artifact in the package %j, which is only like one that may be changed",
    async (packageId) => {
      has({ [FLOW]: flowWith({ ...FILES }, { packageId }) });
      expect(await refusal({ action: "delete_resource", path: SCRIPT })).toContain("[FORBIDDEN_BY_PROFILE]");
      const created = await refusal({ action: "create", artifactId: "acme_new", packageId });
      expect(created).toContain("[FORBIDDEN_BY_PROFILE]");
      expect(sap.changes).toEqual([]);
    },
  );

  it.each(EACH)("$action in a package that may not be changed, whose content nobody reads", async (args) => {
    has({ [FLOW]: flowWith({ ...FILES }, { packageId: "globex", parameters: { host: "acme" } }) });
    const text = await refusal(args);
    expect(text).toContain("[FORBIDDEN_BY_PROFILE]");
    expect(text).toContain("MCP_WRITE_PACKAGES");
    expect(requests()).toEqual([`GET IntegrationDesigntimeArtifacts${ACTIVE}`]);
    nothingChanged();
  });

  it.each(EACH)("$action once somebody else has changed the artifact", async (args) => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme" } }) });
    const read = current();
    sap.artifacts[FLOW]!.files[SCRIPT] = `${String(FILES[SCRIPT])}// a person was here\n`;
    const text = await refusal({ ...args, expectedContentHash: read });
    expect(text).toContain("[CONTENT_CHANGED]");
    // An agent that is told the new hash could go on without looking.
    expect(text).not.toContain(current());
    nothingChanged();
  });

  it("an artifact whose package SAP doesn't name", async () => {
    sap.options = {
      before: ({ url }) => (url.pathname.endsWith(")") ? Response.json({ d: { Id: "acme_orders" } }) : undefined),
    };
    expect(await refusal(EACH[2]!)).toContain("[FORBIDDEN_BY_PROFILE]");
    nothingChanged();
  });

  it("an artifact that isn't there", async () => {
    expect(await refusal({ ...EACH[2]!, artifactId: "acme_other" })).toContain("[UPSTREAM_NOT_FOUND]");
    nothingChanged();
  });

  it("an artifact whose content SAP keeps for itself", async () => {
    sap.options = { before: ({ url }) => (url.pathname.endsWith("$value") ? sapError(400, "Not allowed") : undefined) };
    const text = await refusal(EACH[2]!);
    expect(text).toContain("[NOT_AVAILABLE]");
    expect(text).toContain("can only be configured");
    nothingChanged();
  });

  it("an artifact with a file name that could fake a line of the hash", async () => {
    has({ [FLOW]: flowWith({ ...FILES, "a\nb": "" }) });
    expect(await refusal({ ...EACH[2]!, expectedContentHash: "0".repeat(64) })).toContain("control character");
    nothingChanged();
  });

  it("a file whose name is nothing but an ending", async () => {
    const path = "src/main/resources/script/.groovy";
    has({ [FLOW]: flowWith({ ...FILES, [path]: "return 1" }) });
    expect(await refusal({ action: "delete_resource", path })).toContain("Only files with these endings");
    nothingChanged();
  });

  it("an artifact that is there already", async () => {
    const text = await refusal({ action: "create", packageId: "acme" });
    expect(text).toContain("There is an artifact with this ID already");
    nothingChanged();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["a file that isn't there", { action: "delete_resource", path: "script/enrich.groovy" }, "no file with this path"],
    ["the model of the flow", { action: "delete_resource", path: MODEL }, "the model of a flow"],
    ["an archive", { action: "delete_resource", path: "src/main/resources/lib/helper.jar" }, "no script, mapping"],
    [
      "a file of a type that SAP's operations don't know",
      { action: "replace_resource", path: "src/main/resources/json/order.json", content: "[]" },
      "Only files with these endings",
    ],
    [
      "a new file that is there already",
      { action: "add_resource", fileName: "Enrich.Groovy", content: "a" },
      "already",
    ],
    ["a new file in a folder", { action: "add_resource", fileName: "script/a.js", content: "a" }, "no folder"],
    ["a new file without a name", { action: "add_resource", fileName: ".js", content: "a" }, "up to 100 letters"],
    [
      "a new file with a long name",
      { action: "add_resource", fileName: `${"a".repeat(98)}.js`, content: "a" },
      "up to 100 letters",
    ],
    [
      "a new file with a letter like another",
      { action: "add_resource", fileName: "\u0430.js", content: "a" },
      "A to Z",
    ],
    ["a new archive", { action: "add_resource", fileName: "a.jar", content: "a" }, "Only files with these endings"],
    ["a new model", { action: "add_resource", fileName: "a.iflw", content: "a" }, "Only files with these endings"],
    [
      "the same text",
      { action: "replace_resource", path: SCRIPT, content: "def a = 1\nreturn a\n" },
      "this text already",
    ],
    ["a parameter that isn't there", { action: "set_parameter", parameter: "port", value: "1" }, "no externalized"],
    ["the same value", { action: "set_parameter", parameter: "host", value: "acme" }, "this value already"],
  ])("%s", async (_what, args, said) => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme" } }) });
    expect(await refusal(args)).toContain(said);
    nothingChanged();
  });

  it("one of two files that SAP's operations call the same", async () => {
    has({ [FLOW]: flowWith({ ...FILES, "src/main/resources/script/more/Enrich.groovy": "return 3" }) });
    expect(await refusal({ action: "delete_resource", path: SCRIPT })).toContain("several files with this name");
    nothingChanged();
  });

  it("a mapping in a script collection", async () => {
    const key = "ScriptCollection acme_orders";
    has({ [key]: flowWith({ "src/main/resources/mapping/a.xsl": "<a/>" }) });
    const collection = { artifactType: "script_collection", expectedContentHash: current(key) };
    for (const args of [
      { action: "add_resource", fileName: "b.xsl", content: "<b/>" },
      { action: "delete_resource", path: "src/main/resources/mapping/a.xsl" },
    ]) {
      expect(await refusal({ ...collection, ...args })).toContain("Only scripts can be changed in a script collection");
    }
    nothingChanged();
  });

  it.each<[string, string, string]>([
    ["the mark of a masked secret", `def password = "[REDACTED]"\n`, "its secret"],
    ["the mark of a line that was cut", "def a = … [truncated 20 characters]\n", "isn't the whole file"],
    ["a sign that turns the direction of a line", "def a = 1 // \u202e\n", "Line 1 has the character U+202E"],
    ["a sign without a width", "def a = 1\ndef b\u200b = 2\n", "Line 2 has the character U+200B"],
    ["a space that isn't one", "def a =\u00a01\n", "U+00A0"],
    ["a byte that ends a text elsewhere", "def a\u0000 = 1\n", "U+0000"],
    ["a carriage return within a line", "def a = 1 \rdef b\n", "U+000D"],
    ["a carriage return at its end", "def a = 1\r", "U+000D"],
  ])("a text with %s", async (_what, content, said) => {
    for (const args of [
      { action: "replace_resource", path: SCRIPT },
      { action: "add_resource", fileName: "a.groovy" },
    ]) {
      const text = await refusal({ ...args, content });
      expect(text).toContain("[INVALID_REQUEST]");
      expect(text).toContain(said === "its secret" ? "mark for a secret" : said);
    }
    nothingChanged();
  });

  it("a text that is longer than one that can be read", async () => {
    const content = `// ${"ä".repeat(524_288)}`;
    expect(await refusal({ action: "add_resource", fileName: "a.js", content })).toContain("content takes up to");
    // With the line ends of the file it would be.
    has({ [FLOW]: flowWith({ [SCRIPT]: "a\r\n" }) });
    const lines = "a\n".repeat(400_000);
    const args = { action: "replace_resource", path: SCRIPT };
    expect(await refusal({ ...args, content: lines })).toContain("content takes up to");
    nothingChanged();
    expect((await change({ ...args, content: lines.slice(0, 600_000) })).files).toEqual([`changed ${SCRIPT}`]);
  });

  it("leaves in a file what it had before, such as a space without a break", async () => {
    has({ [FLOW]: flowWith({ [SCRIPT]: "def a = '\u00a0'\n" }) });
    await change({ action: "replace_resource", path: SCRIPT, content: "def b = '\u00a0'\n" });
    const twice = "def b = '\u00a0\u00a0'\n";
    expect(await refusal({ action: "replace_resource", path: SCRIPT, content: twice })).toContain("U+00A0");
    expect(sap.changes).toHaveLength(1);
  });

  it("a mark that the file had, in any other line than before", async () => {
    // The first line is by whoever wrote the script, the second is what a reader sees of the third.
    const [own, seen, real] = [`log("[REDACTED]")`, `def password = "[REDACTED]"`, `def password = "${SECRET}"`];
    has({ [FLOW]: flowWith({ [SCRIPT]: `${own}\r\n${real}\r\nreturn 1\r\n` }) });
    const replace = (...lines: string[]) => ({
      action: "replace_resource",
      path: SCRIPT,
      content: lines.map((line) => `${line}\n`).join(""),
    });
    for (const lines of [
      // One mark as before, in the place of the secret.
      ["log(1)", seen, "return 2"],
      [own, seen, "return 2"],
      [own, own, "return 2"],
      [`${own} // same`, "return 2"],
    ]) {
      expect(await refusal(replace(...lines))).toContain("mark for a secret");
    }
    nothingChanged();
    expect((await change(replace(own, "return 2"))).files).toEqual([`changed ${SCRIPT}`]);
  });

  it.each(["groovy", "js", "enrich."])("%j as the name of a new file, which has no ending", async (fileName) => {
    expect(await refusal({ action: "add_resource", fileName, content: "var a" })).toContain("with these endings");
    nothingChanged();
  });

  // What the tool that describes a flow shows of a value isn't the value.
  it.each<[string, string, string]>([
    ["the mark of a masked secret", "[REDACTED]", "mark for a secret"],
    ["the mark of a masked secret in it", "user=acme;[REDACTED];host=acme.example.test", "mark for a secret"],
    ["an address without its query", "https://acme.example.test/cb?…", "left out a part of an address"],
    ["an address without its user", "https://…@acme.example.test/cb", "left out a part of an address"],
    ["the start of a long text", `${"a".repeat(500)}… [truncated]`, "isn't the whole one"],
  ])("a value with %s", async (_what, value, said) => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme" } }) });
    expect(await refusal({ action: "set_parameter", parameter: "host", value })).toContain(said);
    nothingChanged();
    // Somebody else can have written the same there.
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: `${value}\na` } }) });
    await change({ action: "set_parameter", parameter: "host", value: `${value}\nb` });
    expect(sap.changes).toHaveLength(1);
  });

  it.each([
    "user=acme;password=geheim;host=acme.example.test",
    "https://acme.example.test/cb?code=acme",
    "https://acme:geheim@acme.example.test/cb",
  ])("the new value of a parameter that holds something masked: %s", async (value) => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { target: value } }) });
    const text = await refusal({ action: "set_parameter", parameter: "target", value: "globex" });
    expect(text).toContain("[NOT_AVAILABLE] The value that this parameter has now holds something");
    expect(text).not.toMatch(/geheim|code=/);
    nothingChanged();
  });
});

// ---------------------------------------------------------------------------
// The text as it is written
// ---------------------------------------------------------------------------

describe("the text of a file", () => {
  const written = () => sap.artifacts[FLOW]?.files[SCRIPT]?.toString();
  const replace = (content: string) => change({ action: "replace_resource", path: SCRIPT, content });

  it("keeps the line ends that the file had, and says so", async () => {
    has({ [FLOW]: flowWith({ [SCRIPT]: "def a = 1\r\nreturn a\r\n" }) });
    const { item } = await replace("def a = 2\nreturn a\n");
    expect(written()).toBe("def a = 2\r\nreturn a\r\n");
    expect(item.notes).toEqual([expect.stringContaining("CR LF")]);
    // One that writes them itself gets what it sends.
    expect((await replace("def a = 3\r\nreturn a\r\n")).item.notes).toBeUndefined();
    expect(written()).toBe("def a = 3\r\nreturn a\r\n");
  });

  it("leaves the line ends alone if the file had both", async () => {
    has({ [FLOW]: flowWith({ [SCRIPT]: "def a = 1\r\nreturn a\n" }) });
    expect((await replace("def a = 2\nreturn a\n")).item.notes).toBeUndefined();
    expect(written()).toBe("def a = 2\nreturn a\n");
  });

  it("keeps the mark for the byte order that the file had, and says so", async () => {
    has({ [FLOW]: flowWith({ [SCRIPT]: "\uFEFFdef a = 1\n" }) });
    const { item } = await replace("def a = 2\n");
    expect(written()).toBe("\uFEFFdef a = 2\n");
    expect(item.notes).toEqual([expect.stringContaining("byte order")]);
    expect(await refusal({ action: "replace_resource", path: SCRIPT, content: "\uFEFFdef a = 3\n" })).toContain(
      "U+FEFF",
    );
  });

  it("can have letters of every language", async () => {
    await replace("// für Zoë, 注文 😀\n\treturn 1\n");
    expect(written()).toBe("// für Zoë, 注文 😀\n\treturn 1\n");
  });

  it("is written also with a secret in it, and the result says so without it", async () => {
    const { item, text } = await replace(`def password = "${SECRET}"\n`);
    expect(item.notes).toEqual([expect.stringContaining("looks like a password")]);
    expect(text + JSON.stringify(s.log) + s.output.text).not.toContain(SECRET);
    // The one that was there before isn't new, and another one in its place is.
    expect((await replace(`def password = "${SECRET}" // same\n`)).item.notes).toBeUndefined();
    expect((await replace(`def password = "globex12"\n`)).item.notes).toEqual([
      expect.stringContaining("looks like a password"),
    ]);
  });

  it("can be a part of a long file, and the result says so", async () => {
    const lines = Array.from({ length: 501 }, (_, n) => `line ${n}\n`);
    has({ [FLOW]: flowWith({ [SCRIPT]: lines.join("") }) });
    expect((await replace([...lines.slice(0, 500), "other\n"].join(""))).item.notes).toBeUndefined();
    const { item } = await replace(lines.slice(0, 500).join(""));
    expect(item.notes).toEqual(["The file had 501 lines, and the new text has 500."]);
    // This one a reader gets as a whole.
    expect((await replace(lines.slice(0, 20).join(""))).item.notes).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Afterwards
// ---------------------------------------------------------------------------

describe("the artifact after the change", () => {
  const REPLACE = { action: "replace_resource", path: SCRIPT, content: "return 2\n" };

  it("has no hash as long as SAP doesn't show the change", async () => {
    const files = { ...sap.artifacts[FLOW]!.files };
    sap.options = { afterChange: (artifact) => (artifact.shown = files) };
    const { item, text } = await change(REPLACE);
    expect(item.content_hash).toBeNull();
    expect(item.changed_files).toBeUndefined();
    expect(item.previous_content_hash).toBe(hashOf(files));
    expect(item.notes).toEqual([expect.stringContaining("doesn't show it yet")]);
    expect(JSON.parse(text)).toMatchObject({ contentHash: null, notes: item.notes });
  });

  it.each([
    [403, "UPSTREAM_FORBIDDEN"],
    [404, "UPSTREAM_NOT_FOUND"],
    [200, "UPSTREAM_INVALID_RESPONSE"],
  ])("may not be readable (%i), and the call has worked all the same", async (status, code) => {
    let changed = false;
    sap.options = {
      before: ({ url }) => {
        if (!changed || !url.pathname.endsWith("$value")) return undefined;
        return status === 200 ? new Response("<html>") : sapError(status);
      },
      afterChange: () => (changed = true),
    };
    const { item } = await change(REPLACE);
    expect(item.content_hash).toBeNull();
    expect(item.notes).toEqual([`SAP has accepted the change. The artifact couldn't be read again: ${code}.`]);
    expect(sap.changes).toHaveLength(1);
  });

  it("shows what somebody else has changed at the same time", async () => {
    sap.options = { afterChange: ({ files }) => (files["src/main/resources/script/other.js"] = "var a") };
    const { item, files } = await change(REPLACE);
    expect(files).toEqual([`changed ${SCRIPT}`, "added src/main/resources/script/other.js"]);
    expect(item.notes).toEqual([expect.stringContaining("More files differ")]);
    expect(item.content_hash).toBe(current());
  });

  it("doesn't take a file with a longer name for the new one", async () => {
    sap.options = { afterChange: ({ files }) => (files["src/main/resources/script/ab.js"] = "var a") };
    const { item, files } = await change({ action: "add_resource", fileName: "b.js", content: "var b" });
    expect(files).toEqual(["added src/main/resources/script/ab.js", "added src/main/resources/script/b.js"]);
    expect(item.notes).toEqual([expect.stringContaining("More files differ")]);
  });

  it("has no hash for the next change if a file name then has a control character", async () => {
    sap.options = { afterChange: ({ files }) => (files["src/main/resources/script/a\u0001.js"] = "var a") };
    const { item } = await change(REPLACE);
    expect(item.content_hash).toBeNull();
    expect(item.notes).toEqual([expect.stringContaining("control character")]);
  });

  it("says when the file isn't among what differs", async () => {
    const old = sap.artifacts[FLOW]!.files[SCRIPT]!;
    sap.options = {
      afterChange: ({ files }) => {
        files[SCRIPT] = old;
        files[MODEL] = "<model a='1'/>";
      },
    };
    const { item, files } = await change(REPLACE);
    expect(files).toEqual([`changed ${MODEL}`]);
    expect(item.notes).toEqual([
      expect.stringContaining("isn't among those that differ"),
      expect.stringContaining("More files differ"),
    ]);
  });

  it("says when SAP has stored something else", async () => {
    sap.options = { afterChange: ({ files }) => (files[SCRIPT] = "return 2") };
    expect((await change(REPLACE)).item.notes).toEqual([expect.stringContaining("not byte for byte")]);
  });

  it("compares the new file and not one of the same name in another folder", async () => {
    const { item, files } = await change({ action: "add_resource", fileName: "order.xsd", content: "<schema a='1'/>" });
    expect(files).toEqual(["added src/main/resources/xsd/order.xsd"]);
    expect(item.notes).toBeUndefined();
  });

  it("can be the same as before for a version, and the result says what that means", async () => {
    const files = { ...sap.artifacts[FLOW]!.files };
    sap.options = { afterChange: (artifact) => (artifact.files = files) };
    const { item } = await change({ action: "save_version", newVersion: "1.0.8" });
    expect(item).toMatchObject({ content_hash: current(), previous_content_hash: current(), changed_files: [] });
    expect(item.notes).toEqual([expect.stringContaining("SAP may not show the version yet")]);
    // It is no reason to hold up the next change.
    sap.options = {};
    expect((await change(REPLACE)).item.content_hash).toBe(current());
  });

  it("can be the same as before for a parameter that SAP keeps apart from the archive", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme" } }) });
    const files = { ...sap.artifacts[FLOW]!.files };
    sap.options = { afterChange: (artifact) => (artifact.files = files) };
    const { item } = await change({ action: "set_parameter", parameter: "host", value: "globex" });
    expect(item).toMatchObject({ content_hash: current(), previous_content_hash: current(), changed_files: [] });
    expect(item.notes).toEqual([expect.stringContaining("SAP has the new value of the parameter")]);
    expect(requests()).toHaveLength(6);
    expect((await change({ action: "set_parameter", parameter: "host", value: "acme" })).item.content_hash).toBe(
      current(),
    );
  });

  it("has no hash as long as SAP shows the old value of a parameter", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme" } }) });
    const files = { ...sap.artifacts[FLOW]!.files };
    sap.options = {
      afterChange: (artifact) => {
        artifact.files = files;
        artifact.parameters = { host: "acme" };
      },
    };
    const { item } = await change({ action: "set_parameter", parameter: "host", value: "globex" });
    expect(item.content_hash).toBeNull();
    expect(item.notes).toEqual([expect.stringContaining("doesn't show it yet")]);
  });

  it("names a hundred files at most", async () => {
    sap.options = {
      afterChange: ({ files }) => {
        for (let at = 0; at < 100; at++) files[`src/main/resources/script/${at}.js`] = "var a";
      },
    };
    const { item } = await change(REPLACE);
    expect(item.changed_files).toHaveLength(100);
    expect(item.notes).toContain("101 files differ. The first 100 are named.");
  });

  it("isn't read after a change that SAP refuses", async () => {
    sap.options = { before: ({ method }) => (method === "PUT" ? sapError(409, "Locked by somebody") : undefined) };
    const text = await refusal(REPLACE);
    expect(text).toContain("Locked by somebody");
    expect(requests().at(-1)).toMatch(/^PUT /);
    // The next call isn't held up.
    sap.options = {};
    expect((await change(REPLACE)).item.content_hash).toBe(current());
  });
});

/** SAP answers a change of a file with 202, "Update triggered". */
describe("a change that SAP doesn't show yet", () => {
  const replace = (content: string) => ({ action: "replace_resource", path: SCRIPT, content });
  let old: string | undefined;
  /** The first change is made, and whoever reads the artifact gets the content from before. */
  beforeEach(async () => {
    const { files } = sap.artifacts[FLOW]!;
    old = hashOf(files);
    sap.artifacts[FLOW]!.shown = { ...files };
    expect((await change(replace("return 1\n"))).item.content_hash).toBeNull();
    expect(sap.changes).toHaveLength(1);
  });
  const next = () => ({ ...replace("return 2\n"), expectedContentHash: old });

  it("isn't overwritten by one that names the content from before", async () => {
    for (const args of [next(), { action: "save_version", newVersion: "1.0.8", expectedContentHash: old }]) {
      const text = await refusal(args);
      expect(text).toContain("[CONTENT_CHANGED] This server has sent a change of this artifact a moment ago");
    }
    const planned = await send(next(), "sap_plan_change");
    expect(planned.content[0]?.text).toContain("[CONTENT_CHANGED]");
    expect(sap.changes).toHaveLength(1);
  });

  it("is the start for the next one once SAP shows it", async () => {
    delete sap.artifacts[FLOW]!.shown;
    expect((await change({ ...next(), expectedContentHash: current() })).item.content_hash).toBe(current());
    expect(sap.changes).toHaveLength(2);
  });

  it("holds up nobody once SAP has shown it and somebody has taken it back", async () => {
    delete sap.artifacts[FLOW]!.shown;
    const before = FILES[SCRIPT] as string;
    expect((await change({ ...replace(before), expectedContentHash: current() })).item.content_hash).toBe(old);
    await change(next());
    expect(sap.changes).toHaveLength(3);
  });

  it("holds up nobody for longer than two minutes", async () => {
    waited(119_000);
    expect(await refusal(next())).toContain("[CONTENT_CHANGED]");
    waited(2_000);
    await change(next());
    expect(sap.changes).toHaveLength(2);
  });

  it("is remembered for each artifact", async () => {
    const other = flowWith({ ...FILES });
    sap.artifacts["Integration acme_other"] = { ...other, shown: { ...other.files } };
    // This action has no use for a number, so it is still a change of the content.
    const numbered = { ...next(), artifactId: "acme_other", newVersion: "2.0.0" };
    expect((await change(numbered)).item.content_hash).toBeNull();
    for (const artifactId of ["acme_orders", "acme_other"]) {
      expect(await refusal({ ...next(), artifactId })).toContain("[CONTENT_CHANGED]");
    }
  });

  it("holds up no other artifact, and no other deployment", async () => {
    sap.artifacts["Integration acme_other"] = flowWith({ ...FILES });
    const { item } = await change({ ...next(), artifactId: "acme_other" });
    expect(item.previous_content_hash).toBe(old);
    const other = await connectAudited({ env: CHANGES });
    try {
      other.recorder.respondWith(sap.respond);
      const args = { artifactType: "integration_flow", artifactId: "acme_orders", ...next() };
      expect((await other.call(TOOL, args)).isError ?? false).toBe(false);
    } finally {
      await other.close();
    }
  });
});

describe("a change of which nobody knows whether SAP has made it", () => {
  const REPLACE = { action: "replace_resource", path: SCRIPT, content: "return 2\n" };
  const answered = (answer: () => Response) => {
    sap.options = { before: ({ method }) => (method === "PUT" ? answer() : undefined) };
  };

  it.each<[string, () => Response, string]>([
    ["fails", () => sapError(500, "Failed somehow"), "UPSTREAM_ERROR"],
    ["isn't there", () => sapError(503), "UPSTREAM_UNAVAILABLE"],
    ["takes too long", () => sapError(408), "UPSTREAM_ERROR"],
    ["shows a page to sign in", () => new Response("<html>"), "UPSTREAM_INVALID_RESPONSE"],
  ])("because SAP %s, is one to look at", async (_what, answer, code) => {
    answered(answer);
    const { isError, content, structuredContent } = await send(REPLACE);
    expect(isError).toBe(true);
    expect(content[0]?.text).toMatch(
      new RegExp(`^\\[${code}\\] [^]*\\nSAP may have made this change all the same\\. Read`),
    );
    // This server's words stand apart from SAP's.
    expect(structuredContent).toMatchObject({ error_code: code, retryable: false });
    const { message, untrusted } = structuredContent as { message?: string; untrusted?: { message: string } };
    expect(message).toMatch(/^SAP may have made this change all the same\. /);
    expect(untrusted?.message).not.toContain("may have made");
    expect(s.output.records()[1]).toMatchObject({ outcome: "unknown", error_code: code });
  });

  it("holds up the next one for as long as SAP shows the content from before, or two minutes", async () => {
    answered(() => sapError(500));
    expect(await refusal(REPLACE)).toContain("this server takes the next change of it after two minutes");
    sap.options = {};
    expect(await refusal(REPLACE)).toContain("[CONTENT_CHANGED] This server has sent a change of this artifact");
    expect(sap.changes).toHaveLength(1);
    // It was made after all.
    sap.artifacts[FLOW]!.files[SCRIPT] = "return 2\n";
    await change({ ...REPLACE, content: "return 3\n" });
    answered(() => sapError(500));
    await refusal(REPLACE);
    sap.options = {};
    waited(121_000);
    await change(REPLACE);
    expect(sap.changes).toHaveLength(4);
  });

  it("holds up nobody if it was a new version of the same content, or a new artifact", async () => {
    sap.options = { before: ({ method }) => (method === "POST" ? sapError(500) : undefined) };
    const version = { action: "save_version", newVersion: "1.0.8" };
    const create = { action: "create", artifactId: "acme_new", packageId: "acme", name: "New" };
    for (const args of [version, create]) {
      const text = await refusal(args);
      expect(text).toContain("SAP may have made this change all the same.");
      expect(text).not.toContain("two minutes");
    }
    sap.options = {};
    await change(version);
    await change(REPLACE);
  });

  it.each([400, 403, 404, 409, 423, 429])("isn't one that SAP refuses with %i", async (status) => {
    answered(() => sapError(status, "Refused"));
    const { content, structuredContent } = await send(REPLACE);
    expect(content[0]?.text).toContain("Refused");
    expect(content[0]?.text).not.toContain("may have made");
    expect(structuredContent).not.toHaveProperty("message");
  });
});

describe("calls at the same time", () => {
  it("for one artifact come one after the other, so the second finds another content", async () => {
    const [first, second] = await Promise.all(
      ["return 2\n", "return 3\n"].map((content) => send({ action: "replace_resource", path: SCRIPT, content })),
    );
    expect(first?.isError ?? false).toBe(false);
    expect(second?.content[0]?.text).toContain("[CONTENT_CHANGED]");
    expect(sap.changes).toHaveLength(1);
    expect(sap.artifacts[FLOW]?.files[SCRIPT]?.toString()).toBe("return 2\n");
  });
});

// ---------------------------------------------------------------------------
// The plan, and the records
// ---------------------------------------------------------------------------

describe("the plan of a change", () => {
  interface Plan {
    readonly access: string;
    readonly digest: string;
    readonly state: Readonly<Record<string, unknown>>;
    readonly notes?: readonly string[];
    readonly untrusted: { readonly arguments: object; readonly request: object; readonly difference?: string };
  }
  async function plan(args: Record<string, unknown>): Promise<Plan> {
    const { isError, content, structuredContent } = await send(args, "sap_plan_change");
    expect(isError ?? false, content[0]?.text).toBe(false);
    expect(sap.changes).toEqual([]);
    return (JSON.parse(JSON.stringify(structuredContent)) as { item: Plan }).item;
  }

  it("shows what the text becomes, line by line, and no secret that was there", async () => {
    has({ [FLOW]: flowWith({ [SCRIPT]: `def password = "${SECRET}"\ndef a = 1\nreturn a\n` }) });
    const content = `def password = "globex12"\ndef a = 1\nreturn a + 1\n`;
    const found = await plan({ action: "replace_resource", path: SCRIPT, content });
    expect(found.access).toBe("destructive");
    expect(found.state).toEqual({
      checked: true,
      exists: true,
      content_hash: current(),
      untrusted: { package_id: "acme", saved_version: "1.0.7" },
    });
    expect(found.untrusted.difference?.split("\n")).toEqual([
      "@@ -1,3 +1,3 @@",
      '-def password = "[REDACTED]"',
      '+def password = "globex12"',
      " def a = 1",
      "-return a",
      "+return a + 1",
    ]);
    expect(found.notes).toEqual([
      expect.stringContaining("looks like a password"),
      "In the lines that go, secrets are masked. The new text is shown as it was sent.",
    ]);
    const sha256 = fileHash({ path: "", content: Buffer.from(content) });
    const facts = `[${Buffer.byteLength(content)} bytes, SHA-256 ${sha256}]`;
    expect(found.untrusted.arguments).toMatchObject({ path: SCRIPT, content: facts });
    expect(found.untrusted.request).toEqual({
      method: "PUT",
      path: `/api/v1/IntegrationDesigntimeArtifacts${ACTIVE}/$links/Resources(Name='enrich.groovy',ResourceType='groovy')`,
      body: { ResourceContent: facts },
    });
    expect(JSON.stringify(found)).not.toContain(SECRET);
  });

  it("shows a new file and one that goes", async () => {
    const added = await plan({ action: "add_resource", fileName: "a.js", content: "var a\nvar b\n" });
    expect(added.access).toBe("write");
    expect(added.untrusted.difference).toBe("@@ -0,0 +1,2 @@\n+var a\n+var b");
    const deleted = await plan({ action: "delete_resource", path: SCRIPT });
    expect(deleted.access).toBe("destructive");
    expect(deleted.untrusted.difference).toBe("@@ -1,2 +0,0 @@\n-def a = 1\n-return a");
    has({ [FLOW]: flowWith({ [SCRIPT]: "" }) });
    const empty = await plan({ action: "delete_resource", path: SCRIPT });
    expect(empty.untrusted).not.toHaveProperty("difference");
    expect(empty.notes).toEqual(["The file is empty."]);
  });

  it("shows the value that a parameter has now", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme", list: "a,".repeat(400) } }) });
    const { state, untrusted, notes } = await plan({ action: "set_parameter", parameter: "host", value: "globex" });
    expect(state["untrusted"]).toMatchObject({ parameter: { value: "acme" } });
    expect(untrusted.arguments).toMatchObject({ parameter: "host", value: "globex" });
    expect(untrusted).not.toHaveProperty("difference");
    expect(notes).toBeUndefined();
    // Of a long one only the start, and the plan says so.
    const long = await plan({ action: "set_parameter", parameter: "list", value: "b" });
    expect(long.notes).toEqual(["The value had 800 characters, more than this server shows. The new one has 1."]);
  });

  it("doesn't exist where a result has no room for all of it", async () => {
    const other = await connectAudited({ env: { ...CHANGES, MCP_MAX_RESULT_BYTES: "20000" } });
    try {
      other.recorder.respondWith(sap.respond);
      const planned = (lines: number) =>
        other.call("sap_plan_change", {
          tool: TOOL,
          arguments: {
            action: "add_resource",
            artifactType: "integration_flow",
            artifactId: "acme_orders",
            expectedContentHash: current(),
            fileName: "a.js",
            content: `var a = ""\n`.repeat(lines),
          },
        });
      const refused = (await planned(1_200)).content[0]?.text;
      expect(refused).toContain("[INVALID_REQUEST] This change can't be planned here");
      expect(refused).toContain("MCP_MAX_RESULT_BYTES");
      const { isError, structuredContent } = await planned(1_000);
      expect(isError ?? false).toBe(false);
      const { item, page } = structuredContent as { item: Plan; page?: object };
      expect(item.untrusted.difference?.split("\n")).toHaveLength(1_001);
      expect(page).toBeUndefined();
    } finally {
      await other.close();
    }
    // One that shows no text is cut like every result.
    const small = await connectAudited({ env: { ...CHANGES, MCP_MAX_RESULT_BYTES: "1024" } });
    try {
      small.recorder.respondWith(sap.respond);
      const create = { action: "create", artifactType: "integration_flow", artifactId: "acme_new", packageId: "acme" };
      const { isError, content } = await small.call("sap_plan_change", { tool: TOOL, arguments: create });
      expect(isError ?? false, content[0]?.text).toBe(false);
    } finally {
      await small.close();
    }
  });

  it("says that a new artifact isn't there yet", async () => {
    const { state } = await plan({ action: "create", artifactId: "acme_new", packageId: "acme" });
    expect(state).toEqual({ checked: true, exists: false, untrusted: { package_id: "acme" } });
  });

  it("passes on what the text brings with it", async () => {
    has({ [FLOW]: flowWith({ [SCRIPT]: "def a = 1\r\n" }) });
    const content = `def password = "${SECRET}"\n`;
    const { notes } = await plan({ action: "replace_resource", path: SCRIPT, content });
    expect(notes).toEqual([expect.stringMatching(/CR LF.*looks like a password/)]);
  });

  it("belongs to one text and one content", async () => {
    const replace = (content: string) => plan({ action: "replace_resource", path: SCRIPT, content });
    const first = await replace("return 2\n");
    expect((await replace("return 2\n")).digest).toBe(first.digest);
    expect((await replace("return 3\n")).digest.split(".")[0]).not.toBe(first.digest.split(".")[0]);
    sap.artifacts[FLOW]!.files[MODEL] = "<model a='1'/>";
    expect((await replace("return 2\n")).digest).not.toBe(first.digest);
  });

  it("doesn't exist for what would be refused, nor for a change that nobody would read", async () => {
    const refused = async (args: Record<string, unknown>) =>
      (await send(args, "sap_plan_change")).content[0]?.text ?? "";
    expect(await refused({ action: "delete_resource", path: MODEL })).toContain("[NOT_AVAILABLE]");
    has({ [FLOW]: flowWith({ ...FILES }, { packageId: "globex" }) });
    expect(await refused({ action: "delete_resource", path: SCRIPT })).toContain("[FORBIDDEN_BY_PROFILE]");
    has({ [FLOW]: flowWith({ ...FILES }) });
    const long = { action: "add_resource", fileName: "a.js", content: "var a = 1\n".repeat(25_000) };
    expect(await refused(long)).toContain("nobody would read");
    expect(sap.changes).toEqual([]);
    // Without an approval it can be made.
    expect((await change(long)).files).toEqual(["added src/main/resources/script/a.js"]);
  });
});

describe("the record of a change", () => {
  it("names the package, the file and the content before and after, and never the text", async () => {
    const before = current();
    await change({ action: "replace_resource", path: SCRIPT, content: "return 2 // unusual\n" });
    const [requested, completed, ...others] = s.output.records();
    expect(others).toEqual([]);
    const targets = { artifact_type: "integration_flow", content_hash: before, path: SCRIPT };
    expect(requested).toMatchObject({ type: "change_requested", targets });
    expect(completed).toMatchObject({
      type: "change_completed",
      outcome: "success",
      sap: { ci: { package: { id: "acme" }, iflow: { id: "acme_orders" } } },
      targets: {
        ...targets,
        file_bytes: "20",
        file_sha256: fileHash({ path: "", content: Buffer.from("return 2 // unusual\n") }),
        new_content_hash: current(),
      },
    });
    const kept = s.output.text + JSON.stringify(s.log);
    expect(kept).not.toContain("unusual");
    expect(kept).not.toContain(base64("return 2 // unusual\n"));
  });

  it("names what each action is about, whatever else the caller sends", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme" } }) });
    // Too much for every action.
    const args = {
      packageId: "globex",
      name: "Orders",
      path: SCRIPT,
      fileName: "new.js",
      content: "var a",
      parameter: "host",
      value: "globex",
      newVersion: "1.0.8",
    };
    const named = async (action: string, more: Record<string, unknown> = {}) => {
      s.output.text = "";
      const { item, text } = await change({ ...args, action, ...more });
      const [requested, completed] = s.output.records().map((record) => ({
        sap: record["sap"],
        targets: record["targets"] as Record<string, string>,
      }));
      const hashes = { content_hash: item.previous_content_hash, new_content_hash: item.content_hash };
      expect(completed?.targets).toEqual({ ...requested?.targets, ...completed?.targets, ...hashes });
      const names = (targets: Record<string, string> = {}) =>
        Object.fromEntries(Object.entries(targets).filter(([name]) => !/hash|file_bytes|file_sha256/.test(name)));
      expect(names(requested?.targets)).toEqual(names(completed?.targets));
      // The package that the caller names isn't the one of the artifact.
      expect(requested?.sap).toEqual({ client_id: "cpi-client", ci: { iflow: { id: "acme_orders" } } });
      expect(completed?.sap).toEqual({
        client_id: "cpi-client",
        ci: { package: { id: "acme" }, iflow: { id: "acme_orders" } },
      });
      const { package_id: _package, artifact_id: _artifact, ...about } = item.untrusted;
      const { artifact_type: _type, ...recorded } = names(completed?.targets);
      // The result names the same, and so does its text.
      expect(Object.values(recorded)).toEqual(Object.values(about));
      const said = Object.keys(JSON.parse(text) as object);
      return [Object.keys(recorded), said.filter((name) => Object.hasOwn(args, name) && name !== "packageId")];
    };
    expect(await named("add_resource")).toEqual([["file_name"], ["fileName"]]);
    expect(await named("replace_resource")).toEqual([["path"], ["path"]]);
    expect(await named("delete_resource")).toEqual([["path"], ["path"]]);
    expect(await named("set_parameter")).toEqual([["parameter"], ["parameter"]]);
    expect(await named("save_version")).toEqual([["new_version"], ["newVersion"]]);
  });

  it("has the size and the hash of what SAP got, and not of what the caller sent", async () => {
    has({ [FLOW]: flowWith({ [SCRIPT]: "def a = 1\r\nreturn a\r\n" }) });
    await change({ action: "replace_resource", path: SCRIPT, content: "return 2\n" });
    const content = Buffer.from("return 2\r\n");
    expect(s.output.records()[1]).toMatchObject({
      targets: { file_bytes: "10", file_sha256: fileHash({ path: "", content }) },
    });
  });

  it("of a new artifact has no hash from before, whatever the caller sends", async () => {
    await change({
      action: "create",
      artifactId: "acme_new",
      packageId: "acme",
      expectedContentHash: "0".repeat(64),
      path: SCRIPT,
    });
    const [requested, completed] = s.output.records();
    expect(requested?.["targets"]).toEqual({ artifact_type: "integration_flow" });
    expect(completed?.["targets"]).toEqual({
      artifact_type: "integration_flow",
      new_content_hash: current("Integration acme_new"),
    });
  });

  it("has no name with a space in it, and the event in the log has it", async () => {
    const [path, parameter] = ["src/main/resources/xsd/order item.xsd", "host name"];
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { [parameter]: "acme" } }) });
    await change({ action: "replace_resource", path, content: "<schema a='1'/>" });
    await change({ action: "set_parameter", parameter, value: "globex" });
    const records = s.output.records().map(({ targets }) => targets as Record<string, unknown>);
    expect(records.map(({ path: file, parameter: name }) => [file, name])).toEqual([
      [null, undefined],
      [null, undefined],
      [undefined, null],
      [undefined, null],
    ]);
    const events = s.log.filter(({ event }) => event === "audit");
    expect(events.map(({ targets }) => targets)).toMatchObject([{ path }, { parameter }]);
  });

  it("of a call for a package that may not be changed names it, and the log says that the call was denied", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { packageId: "globex" }) });
    await refusal({ action: "delete_resource", path: SCRIPT });
    expect(s.output.records()[1]).toMatchObject({
      type: "change_completed",
      error_code: "FORBIDDEN_BY_PROFILE",
      sap: { ci: { package: { id: "globex" }, iflow: { id: "acme_orders" } } },
    });
    expect(s.log.find(({ event }) => event === "tool.call")).toMatchObject({
      outcome: "denied",
      errorCode: "FORBIDDEN_BY_PROFILE",
    });
  });

  it("of a call that is refused says why, and of a script collection its own name", async () => {
    await refusal({ action: "delete_resource", path: SCRIPT, expectedContentHash: "0".repeat(64) });
    expect(s.output.records()[1]).toMatchObject({ type: "change_completed", error_code: "CONTENT_CHANGED" });
    s.output.text = "";
    await refusal({ action: "delete_resource", artifactType: "script_collection", artifactId: "acme_x", path: SCRIPT });
    expect(s.output.records()[1]).toMatchObject({
      error_code: "UPSTREAM_NOT_FOUND",
      targets: { artifact: "acme_x", artifact_type: "script_collection" },
    });
  });

  it("names a parameter, and not its value", async () => {
    has({ [FLOW]: flowWith({ ...FILES }, { parameters: { host: "acme-old" } }) });
    await change({ action: "set_parameter", parameter: "host", value: "acme-new" });
    expect(s.output.records()[1]).toMatchObject({ type: "change_completed", targets: { parameter: "host" } });
    expect(s.output.text).not.toMatch(/acme-(?:old|new)/);
    expect(JSON.stringify(s.log)).not.toMatch(/acme-(?:old|new)/);
  });
});

// ---------------------------------------------------------------------------
// Any changes, one after the other
// ---------------------------------------------------------------------------

describe("whatever is changed", () => {
  const NAMES = ["a.groovy", "b.js", "c.xsl", "d.xsd", "e.wsdl"];
  const line = fc.constantFrom("def a = 1", "return a", "// für Zoë", "", "\tcall()", `password = "${SECRET}"`);
  const text = fc
    .tuple(fc.array(line, { minLength: 1, maxLength: 6 }), fc.constantFrom("\n", "\r\n"))
    .map(([lines, end]) => lines.join(end) + end);
  const step = fc.record({ name: fc.constantFrom(...NAMES), content: text, isDeletion: fc.boolean() });

  it("the result has the hash of what SAP has then, and names what differs", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 6 }), async (steps) => {
        has({ [FLOW]: flowWith({ [MODEL]: "<model/>" }) });
        for (const { name, content, isDeletion } of steps) {
          const { files } = sap.artifacts[FLOW]!;
          const before = { ...files };
          const path = Object.keys(files).find((entry) => entry.endsWith(`/${name}`));
          const args = !path
            ? { action: "add_resource", fileName: name, content }
            : isDeletion
              ? { action: "delete_resource", path }
              : { action: "replace_resource", path, content };
          const { isError, content: said, structuredContent } = await send(args);
          if (isError) {
            // Only a text that is there already, whatever its line ends.
            expect(said[0]?.text).toContain("this text already");
            expect(hashOf(files)).toBe(hashOf(before));
            continue;
          }
          const { item } = JSON.parse(JSON.stringify(structuredContent)) as Changed;
          expect(item.previous_content_hash).toBe(hashOf(before));
          expect(item.content_hash).toBe(hashOf(files));
          expect(item.changed_files).toHaveLength(1);
          expect(JSON.stringify([said, structuredContent])).not.toContain(SECRET);
          if (!isDeletion || !path) {
            const [stored = ""] = Object.entries(files).flatMap(([at, value]) =>
              at.endsWith(`/${name}`) ? [value] : [],
            );
            expect(stored.toString().replaceAll("\r\n", "\n")).toBe(content.replaceAll("\r\n", "\n"));
          }
        }
      }),
      { numRuns: 40 },
    );
  });
});
