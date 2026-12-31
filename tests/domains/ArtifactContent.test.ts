/**
 * tests/domains/ArtifactContent.test.ts
 *
 * sap_cpi_read_artifact_content (docs/adr/0022): the files of an artifact, the text of one, and what differs between
 * two versions. File names and texts are other people's and stand only in `untrusted`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CHARACTERIZATION_ENV,
  connectHarness,
  freezeNondeterminism,
  type ConnectedHarness,
} from "../characterization/harness.js";
import { contentHash, fileHash } from "../../src/core/content-hash.js";
import { keyLine } from "../support/private-key.js";
import { documentedRequests } from "../support/tool-reference.js";
import { zipOf } from "../support/zip.js";

const TOOL = "sap_cpi_read_artifact_content";
const FLOW = { artifactType: "integration_flow", artifactId: "acme_orders" };
const SCRIPT = "src/main/resources/script/enrich.groovy";
const MODEL = "src/main/resources/scenarioflows/integrationflow/acme_orders.iflw";
const SECRET = "acme4711";

type Files = Readonly<Record<string, string | Buffer>>;

const CONTENT: Files = {
  "META-INF/MANIFEST.MF": "Bundle-Version: 1.0.5\r\n",
  [MODEL]: `<model password="${SECRET}"/>`,
  "src/main/resources/scenarioflows/integrationflow/extra.xml": "<model/>",
  "src/main/resources/parameters.prop": `#Sun Dec 22 13:40:35 UTC 2019\nhost=acme\npassword=${SECRET}\n`,
  [SCRIPT]: `import java.util.HashMap\n\ndef password = "${SECRET}"\nreturn message\n`,
  "src/main/resources/lib/helper.jar": Buffer.from([0x50, 0x4b, 3, 4, 0xff]),
  "src/main/resources/mapping/old.xsl": Buffer.from([0xe9, 0x0a]),
  "src/main/resources/script/zero.js": "a\0b",
  "src/main/resources/json/order schema.json": '{"type":"object"}',
};
const filesOf = (files: Files) => Object.entries(files).map(([path, content]) => ({ path, content }));

interface Row {
  readonly change?: string;
  readonly bytes?: number;
  readonly sha256?: string;
  readonly other_bytes?: number;
  readonly other_sha256?: string;
  readonly readable?: boolean;
  readonly untrusted: { readonly path: string };
}

interface Result {
  readonly summary: Readonly<Record<string, unknown>> & { readonly notes?: readonly string[] };
  readonly items?: readonly Row[];
  readonly item?: {
    readonly bytes: number;
    readonly first_line: number;
    readonly masked_places: number;
    readonly masked_characters: number;
    readonly untrusted: { readonly path: string; readonly text: string };
  };
  readonly page?: { truncated: boolean; returned: number; total: number; next?: { skip: number } };
}

let h: ConnectedHarness;

/** One server at a time, because each replaces `fetch`. */
function connected(env: Record<string, string>): void {
  beforeAll(async () => {
    h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env });
  });
  afterAll(() => h.close());
}

/** What SAP has, by the last part of the request: `active`, or the number of a version. */
let versions: Readonly<Record<string, Files>>;

function answer() {
  h.recorder.respondWith(({ url }) => {
    const path = decodeURIComponent(url.pathname);
    if (!path.endsWith("/$value")) return undefined;
    const files = versions[/Version='([^']+)'/.exec(path)?.[1] ?? ""];
    if (!files)
      return Response.json({ error: { code: "Not Found", message: { value: "No such version" } } }, { status: 404 });
    return new Response(new Uint8Array(zipOf(filesOf(files))));
  });
}

/** What was sent to SAP, without the request for a token. */
const requests = () =>
  h.recorder.calls
    .filter(({ kind }) => kind === "api")
    .map(({ method, url }) => `${method} ${decodeURIComponent(new URL(url).pathname)}`);

async function call(args: Record<string, unknown>) {
  answer();
  const response = await h.client.callTool({ name: TOOL, arguments: { ...FLOW, ...args } });
  const { content, structuredContent, isError } = response;
  const [{ text = "" } = {}] = content as Array<{ text?: string }>;
  // As it travels: without fields that have no value.
  return { isError, text, result: JSON.parse(JSON.stringify(structuredContent)) as Result };
}

beforeEach(() => {
  freezeNondeterminism();
  versions = { active: CONTENT };
  h.recorder.calls.length = 0;
});

describe("list", () => {
  connected({});

  it("shows every file with its size and hash, and the hash of the whole", async () => {
    const { result, text } = await call({ action: "list" });
    const files = filesOf(CONTENT).map(({ path, content }) => ({ path, content: Buffer.from(content as string) }));
    expect(result.summary).toEqual({
      artifact_type: "integration_flow",
      content_hash: contentHash(files),
      content_hash_format: "content-hash/v1",
      files: 9,
      untrusted: { artifact_id: "acme_orders", version: "active", manifest_version: "1.0.5" },
    });
    const expected = files.map((file) => ({ bytes: file.content.length, sha256: fileHash(file), path: file.path }));
    const shown = result.items?.map(({ bytes, sha256, untrusted: { path } }) => ({ bytes, sha256, path }));
    expect(shown).toEqual(expected.sort((a, b) => (a.path < b.path ? -1 : 1)));
    expect(result.page).toEqual({ truncated: false, returned: 9, total: 9 });
    expect(requests()).toEqual([
      "GET /api/v1/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='active')/$value",
    ]);
    expect(text).not.toContain(SECRET);
  });

  it("says which files can be read", async () => {
    const { result } = await call({ action: "list" });
    const readable = result.items?.filter((row) => row.readable).map(({ untrusted }) => untrusted.path);
    expect(readable).toEqual(["src/main/resources/json/order schema.json", SCRIPT]);
  });

  it.each([
    ["script_collection", "ScriptCollectionDesigntimeArtifacts"],
    ["message_mapping", "MessageMappingDesigntimeArtifacts"],
    ["value_mapping", "ValueMappingDesigntimeArtifacts"],
  ])("works for a %s", async (artifactType, collection) => {
    const { result } = await call({ action: "list", artifactType, version: "active" });
    expect(result.summary["artifact_type"]).toBe(artifactType);
    expect(requests()).toEqual([`GET /api/v1/${collection}(Id='acme_orders',Version='active')/$value`]);
  });

  it("gives the files in pages", async () => {
    const { result, text } = await call({ action: "list", skip: 2, top: 3 });
    expect(result.items).toHaveLength(3);
    expect(result.page).toEqual({ truncated: true, returned: 3, total: 9, next: { skip: 5 } });
    expect(text).toContain("Results truncated");
    expect((await call({ action: "list", skip: 6, top: 3 })).result.page).toEqual({
      truncated: false,
      returned: 3,
      total: 9,
    });
  });

  it("has no hash when a file name has a control character", async () => {
    versions = { active: { "a\nb.groovy": "x" } };
    const { result, text } = await call({ action: "list" });
    expect(result.summary).not.toHaveProperty("content_hash");
    expect(result.summary).not.toHaveProperty("content_hash_format");
    expect(result.summary.notes?.join()).toContain("control character");
    expect(result.items?.[0]?.untrusted.path).toBe("a\nb.groovy");
    expect(JSON.parse(text)).toMatchObject({ notes: result.summary.notes });
  });
});

describe("read", () => {
  connected({});

  it("shows the text of a script with its secrets masked", async () => {
    const { result, text } = await call({ action: "read", path: SCRIPT });
    const shown = 'import java.util.HashMap\n\ndef password = "[REDACTED]"\nreturn message\n';
    expect(result.item).toMatchObject({ first_line: 1, untrusted: { path: SCRIPT, text: shown } });
    expect(result.item).toMatchObject({ masked_places: 1, masked_characters: SECRET.length });
    expect(result.page).toEqual({ truncated: false, returned: 4, total: 4 });
    expect(result.summary.notes?.join()).toContain("masked");
    expect(JSON.parse(text)).toMatchObject({
      text: shown,
      maskedPlaces: 1,
      maskedCharacters: SECRET.length,
      lines: { first: 1, returned: 4, total: 4 },
    });
    expect(text + JSON.stringify(result)).not.toContain(SECRET);
    expect(requests()).toHaveLength(1);
  });

  it("gives a long file in pages that make up the whole", async () => {
    const lines = Array.from({ length: 1_203 }, (_, n) => `line ${n}\r\n`).concat("the end");
    versions = { active: { "a.js": lines.join("") } };
    const texts: string[] = [];
    let skip: number | undefined = 0;
    while (skip !== undefined) {
      const { result, text } = await call({ action: "read", path: "a.js", skip });
      expect(result.item?.first_line).toBe(skip + 1);
      expect(text.includes("Results truncated")).toBe(result.page?.next !== undefined);
      expect(result.page?.total).toBe(1_204);
      texts.push(result.item?.untrusted.text ?? "");
      skip = result.page?.next?.skip;
    }
    expect(texts).toHaveLength(3);
    expect(texts.join("")).toBe(lines.join(""));
  });

  it("cuts a line that is too long for a result, and goes on with the next", async () => {
    versions = { active: { "a.mmap": `${"x".repeat(300_000)}\nlast` } };
    const { result } = await call({ action: "read", path: "a.mmap" });
    const shown = result.item?.untrusted.text ?? "";
    expect(shown.length).toBeGreaterThan(190_000);
    expect(shown.length).toBeLessThan(200_001);
    expect(shown).toMatch(/… \[truncated \d+ characters\]$/);
    expect(result.summary.notes?.join()).toContain("Line 1 is too long");
    expect(result.page).toEqual({ truncated: true, returned: 1, total: 2, next: { skip: 1 } });
    expect((await call({ action: "read", path: "a.mmap", skip: 1 })).result.item?.untrusted.text).toBe("last");
  });

  it("finds a secret that begins on an earlier page", async () => {
    const line = "acmeAcme".repeat(8);
    versions = { active: { "a.js": [keyLine("BEGIN"), line, line, keyLine("END")].join("\n") } };
    const { result } = await call({ action: "read", path: "a.js", skip: 2, top: 1 });
    expect(result.item?.untrusted.text).toBe("[REDACTED]\n");
    expect(result.item).toMatchObject({ masked_places: 2, masked_characters: 128 });
  });

  it.each([
    ["the model of a flow", MODEL, "model"],
    ["another file next to the model", "src/main/resources/scenarioflows/integrationflow/extra.xml", "model"],
    ["the parameters", "src/main/resources/parameters.prop", "no script"],
    ["a Java archive", "src/main/resources/lib/helper.jar", "no script"],
    ["a file that isn't UTF-8", "src/main/resources/mapping/old.xsl", "UTF-8"],
    ["a file with the character zero", "src/main/resources/script/zero.js", "UTF-8"],
  ])("doesn't show %s", async (_what, path, why) => {
    const { isError, text, result } = await call({ action: "read", path });
    expect(isError).toBe(true);
    expect(result).toMatchObject({ error_code: "NOT_AVAILABLE", retryable: false });
    expect(text).toContain(why);
    expect(text).not.toContain(SECRET);
  });

  it("doesn't show a file of more than a megabyte", async () => {
    versions = { active: { "a.js": "x".repeat(1024 * 1024 + 1), "b.js": "x".repeat(1024 * 1024) } };
    expect((await call({ action: "read", path: "a.js" })).text).toContain("more than 1048576 bytes");
    expect((await call({ action: "read", path: "b.js" })).isError).toBe(false);
  });

  it("refuses a path that the artifact doesn't have, and a missing one", async () => {
    expect((await call({ action: "read", path: "../enrich.groovy" })).text).toContain("no file with this path");
    h.recorder.calls.length = 0;
    expect((await call({ action: "read" })).text).toContain("path is required");
    expect(requests()).toEqual([]);
  });

  it("answers for an empty file, and for lines after the end", async () => {
    versions = { active: { "a.js": "", "b.js": "x\n" } };
    const empty = await call({ action: "read", path: "a.js" });
    expect(empty.result.item?.untrusted.text).toBe("");
    expect(empty.result.page).toEqual({ truncated: false, returned: 0, total: 0 });
    const after = await call({ action: "read", path: "b.js", skip: 5 });
    expect(after.result.page).toEqual({ truncated: false, returned: 0, total: 1 });
  });
});

describe("compare", () => {
  connected({});

  const OLD: Files = {
    ...CONTENT,
    "META-INF/MANIFEST.MF": "Bundle-Version: 1.0.4\r\n",
    [SCRIPT]: "return message\n",
    // Only the time at which it was saved differs.
    "src/main/resources/parameters.prop": `#Mon Dec 23 08:00:00 UTC 2019\nhost=acme\npassword=${SECRET}\n`,
    "src/main/resources/script/gone.js": "1",
    "META-INF/GONE.MF": "2",
  };
  const { "src/main/resources/json/order schema.json": _left, ...BEFORE } = OLD;

  it("shows what was added, removed and changed", async () => {
    versions = { active: CONTENT, "1.0.4": BEFORE };
    const { result, text } = await call({ action: "compare", otherVersion: "1.0.4" });
    expect(result.summary).toMatchObject({ files: 9, other_files: 10, added: 1, removed: 2, changed: 2 });
    expect(result.summary).not.toHaveProperty("notes");
    expect(result.summary["content_hash"]).not.toBe(result.summary["other_content_hash"]);
    expect(result.items?.map(({ change, untrusted }) => [change, untrusted.path])).toEqual([
      ["removed", "META-INF/GONE.MF"],
      ["changed", "META-INF/MANIFEST.MF"],
      ["added", "src/main/resources/json/order schema.json"],
      ["changed", SCRIPT],
      ["removed", "src/main/resources/script/gone.js"],
    ]);
    const [removed, , added, changed] = result.items ?? [];
    expect(added).not.toHaveProperty("other_bytes");
    expect(changed).toMatchObject({ bytes: Buffer.byteLength(CONTENT[SCRIPT] ?? ""), other_bytes: 15, readable: true });
    expect(removed).toMatchObject({ other_bytes: 1 });
    expect(removed).not.toHaveProperty("bytes");
    expect(JSON.parse(text)).toMatchObject({ equal: false, total: 5, otherVersion: "1.0.4" });
    expect(requests()).toEqual(
      ["active", "1.0.4"].map(
        (v) => `GET /api/v1/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='${v}')/$value`,
      ),
    );
  });

  it("notices a change that keeps the size, and says so when a version has no hash", async () => {
    versions = { active: { "a\nb.js": "1", "c.js": "2" }, "1.0.4": { "c.js": "3" } };
    const { result, text } = await call({ action: "compare", otherVersion: "1.0.4" });
    expect(result.items?.map(({ change }) => change)).toEqual(["added", "changed"]);
    expect(result.summary.notes?.join()).toContain("control character");
    expect(JSON.parse(text)).toMatchObject({ notes: result.summary.notes });
  });

  it("finds nothing between equal versions", async () => {
    versions = { active: CONTENT, "1.0.5": CONTENT };
    const { result, text } = await call({ action: "compare", otherVersion: "1.0.5" });
    expect(result.items).toEqual([]);
    expect(result.summary["content_hash"]).toBe(result.summary["other_content_hash"]);
    expect(result.summary).not.toHaveProperty("notes");
    expect(JSON.parse(text)).toMatchObject({ equal: true, changes: [] });
  });

  it("needs a second version", async () => {
    expect((await call({ action: "compare" })).text).toContain("otherVersion is required");
    expect(requests()).toEqual([]);
  });
});

/** SAP's description of its API leaves open whether an older version can be read by its number. */
describe("an archive that names another version", () => {
  connected({});

  const saved = (version: string, more: Files = {}): Files => ({
    "META-INF/MANIFEST.MF": `Manifest-Version: 1.0\r\nBundle-Version: ${version}\r\n`,
    "a.js": "x",
    ...more,
  });
  const notesOf = async (args: Record<string, unknown>) => {
    const { result, text } = await call(args);
    const shown = JSON.parse(text) as Record<string, unknown>;
    expect(shown["notes"]).toEqual(result.summary.notes);
    return { notes: result.summary.notes ?? [], shown, names: result.summary["untrusted"] };
  };

  it.each([{ action: "list" }, { action: "read", path: "a.js" }])("is pointed out by $action", async (args) => {
    versions = { "1.0.4": saved("1.0.5"), "1.0.5": saved("1.0.5"), active: saved("1.0.5") };
    const older = await notesOf({ ...args, version: "1.0.4" });
    expect(older.notes).toEqual([expect.stringContaining("for version names another version")]);
    expect(older.shown).toMatchObject({ version: "1.0.4", manifestVersion: "1.0.5" });
    expect(older.names).toMatchObject({ version: "1.0.4", manifest_version: "1.0.5" });
    for (const version of ["1.0.5", "active"]) expect((await notesOf({ ...args, version })).notes).toEqual([]);
  });

  it("is no proof that two versions are equal", async () => {
    versions = { "1.0.4": saved("1.0.5"), "1.0.5": saved("1.0.5") };
    const { notes, shown, names } = await notesOf({ action: "compare", version: "1.0.5", otherVersion: "1.0.4" });
    expect(notes).toEqual([
      expect.stringContaining("the same archive for both versions"),
      expect.stringContaining("for otherVersion names another version"),
    ]);
    expect(shown).toMatchObject({ manifestVersion: "1.0.5", otherManifestVersion: "1.0.5", changes: [] });
    expect(shown).not.toHaveProperty("equal");
    expect(names).toMatchObject({ manifest_version: "1.0.5", other_manifest_version: "1.0.5" });
  });

  it("goes by the files where the versions have no hash", async () => {
    const files = (content: string) => ({ ...saved("1.0.5"), "a\nb.js": content });
    const compare = { action: "compare", version: "1.0.5", otherVersion: "1.0.4" };
    versions = { "1.0.4": { ...files("1"), "META-INF/MANIFEST.MF": "" }, "1.0.5": files("2") };
    const other = await notesOf(compare);
    expect(other.notes).toEqual([expect.stringContaining("control character")]);
    expect(other.shown).toMatchObject({ equal: false, total: 2 });
    versions = { "1.0.4": { "a\nb.js": "1" }, "1.0.5": { "a\nb.js": "1" } };
    const same = await notesOf(compare);
    expect(same.notes).toEqual([
      expect.stringContaining("control character"),
      expect.stringContaining("the same archive for both versions"),
    ]);
    expect(same.shown).not.toHaveProperty("equal");
  });

  it("is no proof that the current state is equal to an older version, or differs from it", async () => {
    versions = { active: saved("1.0.5"), "1.0.4": saved("1.0.5"), "1.0.3": saved("1.0.5", { "b.js": "y" }) };
    for (const otherVersion of ["1.0.4", "1.0.3"]) {
      const { notes, shown } = await notesOf({ action: "compare", otherVersion });
      expect(notes).toEqual([expect.stringContaining("for otherVersion names another version")]);
      expect(shown).not.toHaveProperty("equal");
    }
  });

  it("says nothing without two numbers to compare", async () => {
    versions = {
      "1.0": saved("1.0.0"),
      "1.0.4": { "a.js": "x" },
      "1.0.5": saved("1.0.5.draft"),
      "1.0.6": saved(`1.0.5${".0".repeat(30)}`),
      acme: saved("1.0.5"),
    };
    for (const version of Object.keys(versions)) {
      const { notes, shown } = await notesOf({ action: "list", version });
      expect(notes).toEqual([]);
      // Nobody names a version like that of 1.0.6.
      expect("manifestVersion" in shown).toBe(!["1.0.4", "1.0.6"].includes(version));
    }
    // Without a manifest only the equal hash can tell.
    versions = { "1.0.4": { "a.js": "x" }, "1.0.5": { "a.js": "x" } };
    const { notes, shown } = await notesOf({ action: "compare", version: "1.0.5", otherVersion: "1.0.4" });
    expect(notes).toEqual([expect.stringContaining("the same archive for both versions")]);
    expect(shown).not.toHaveProperty("equal");
    versions = { "1.0.4": saved("1.0.4"), "1.0.5": saved("1.0.5") };
    expect(await notesOf({ action: "compare", version: "1.0.5", otherVersion: "1.0.4" })).toMatchObject({
      notes: [],
      shown: { equal: false },
    });
    // The same number twice is equal, and so is it in a shorter form.
    versions = { "1.0": saved("1.0"), "1.0.0": saved("1.0") };
    expect(await notesOf({ action: "compare", version: "1.0", otherVersion: "1.0.0" })).toMatchObject({
      notes: [],
      shown: { equal: true },
    });
  });
});

describe("the number of requests", () => {
  connected({});

  it("is the one that the reference tells operators", async () => {
    versions = { active: CONTENT, "1.0.4": CONTENT };
    const sent: Record<string, number> = {};
    for (const args of [
      { action: "list" },
      { action: "read", path: SCRIPT },
      { action: "compare", otherVersion: "1.0.4" },
    ]) {
      h.recorder.calls.length = 0;
      expect((await call(args)).isError).toBe(false);
      sent[args.action] = requests().length;
    }
    expect(sent).toEqual({ list: 1, read: 1, compare: 2 });
    h.recorder.calls.length = 0;
    expect((await call({ action: "list", version: "0.0.1" })).isError).toBe(true);
    expect(requests()).toHaveLength(1 + 1);
    expect(documentedRequests(TOOL)).toEqual({
      "`list` or `read`": "1",
      "`compare`": "2",
      "In addition, if SAP doesn't have the version that was asked for": "1",
    });
  });
});

describe("an archive that is damaged", () => {
  connected({});

  it("is an error of SAP", async () => {
    h.recorder.respondWith(() => new Response("no archive"));
    const { structuredContent } = await h.client.callTool({ name: TOOL, arguments: { ...FLOW, action: "list" } });
    expect(structuredContent).toMatchObject({ error_code: "UPSTREAM_INVALID_RESPONSE" });
  });
});

describe("where the operator shows secrets in other results", () => {
  connected({ MCP_REDACT_SECRETS: "false" });

  it("those in a file stay masked", async () => {
    const { text, result } = await call({ action: "read", path: SCRIPT });
    expect(result.item?.masked_places).toBe(1);
    expect(text).not.toContain(SECRET);
  });
});

describe("with a small limit for results", () => {
  connected({ MCP_MAX_RESULT_BYTES: "6000" });

  it("leaves room for a long file name", async () => {
    const path = `${"é".repeat(900)}.js`;
    versions = { active: { [path]: `${"x".repeat(50)}\n`.repeat(200) } };
    const { result, text } = await call({ action: "read", path });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6_000);
    expect(result.item?.untrusted.path).toBe(path);
    expect(result.item?.untrusted.text).toMatch(/^(?:x{50}\n)+$/);
    expect(result.page?.next?.skip).toBe(result.page?.returned);
    expect(text).not.toContain("Result truncated at");
  });

  it("a page has fewer lines, and all pages make up the whole", async () => {
    const lines = Array.from({ length: 1_000 }, (_, n) => `"${n}"\t${"\\".repeat(20)}é\n`);
    versions = { active: { "a.js": lines.join("") } };
    const texts: string[] = [];
    let skip: number | undefined = 0;
    while (skip !== undefined && texts.length < 100) {
      const { result, text } = await call({ action: "read", path: "a.js", skip, top: 2_000 });
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(6_000);
      expect(text).not.toContain("Result truncated at");
      texts.push(result.item?.untrusted.text ?? "");
      skip = result.page?.next?.skip;
    }
    expect(texts.join("")).toBe(lines.join(""));
  });
});

describe("with the smallest limit for results", () => {
  connected({ MCP_MAX_RESULT_BYTES: "1024" });

  it("a page has one line, and says that it is cut only when it is", async () => {
    versions = { active: { "a.js": `return message\n${"x".repeat(100)}\n` } };
    const { result } = await call({ action: "read", path: "a.js" });
    expect(result.item?.untrusted.text).toBe("return message\n");
    expect(result.page).toEqual({ truncated: true, returned: 1, total: 2, next: { skip: 1 } });
    expect(result.summary).not.toHaveProperty("notes");
    const next = await call({ action: "read", path: "a.js", skip: 1 });
    expect(next.result.summary.notes?.join()).toContain("Line 2 is too long");
  });
});

// Naming the tool in the list of allowed ones doesn't switch it on.
const ALLOWED = { MCP_ALLOWED_TOOLS: `${TOOL},sap_cpi_describe_integration_flow` };
describe.each<Record<string, string>>([{}, { MCP_TOOL_VISIBILITY: "all" }, ALLOWED])(
  "without MCP_ALLOW_CONTENT_READS (%o)",
  (env) => {
    connected({ ...env, MCP_ALLOW_CONTENT_READS: "" });

    it("nobody is offered the tool", async () => {
      const names = (await h.client.listTools()).tools.map(({ name }) => name);
      expect(names).not.toContain(TOOL);
      expect(names).toContain("sap_cpi_describe_integration_flow");
      const refused = await h.client.callTool({ name: TOOL, arguments: { ...FLOW, action: "list" } }).catch(String);
      expect(JSON.stringify(refused)).toContain(`Tool ${TOOL} not found`);
      expect(requests()).toEqual([]);
    });
  },
);
