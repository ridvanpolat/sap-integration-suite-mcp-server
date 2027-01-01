/**
 * tests/security/export-content.test.ts
 *
 * What the export tool returns while the server masks secrets (ADR 0008). They are masked by the names of their fields,
 * which only JSON has. So data is returned as JSON or not at all, and only files, payloads and what holds no secret the
 * way SAP sends them.
 */

import { afterAll, describe, expect, it } from "vitest";
import { CHARACTERIZATION_ENV, connectHarness, textOf, type ConnectedHarness } from "../characterization/harness.js";
import { isContentPath, isDataInBinary, isPayloadPath } from "../../src/core/export-content.js";
import { isClear, isFieldValue, namesIn } from "../../src/core/http/address.js";

type Format = "json" | "binary";
type Answer = () => Response;

const SECRET = "tiger-9";
const FORMATS = ["json", "binary"] as const;
const SHOWN = { MCP_REDACT_SECRETS: "false" };
const withPayloads = (isAllowed: boolean) => ({ MCP_ALLOW_PAYLOAD_ACCESS: String(isAllowed) });

let h: ConnectedHarness | undefined;
let settings = "";
afterAll(() => h?.close());

/** A body with this type, or without any: only bytes get none from `Response`. */
const answer =
  (body: string | Uint8Array<ArrayBuffer>, type?: string): Answer =>
  () =>
    new Response(typeof body === "string" ? new TextEncoder().encode(body) : body, {
      headers: type ? { "content-type": type } : {},
    });

/** Calls the tool, and returns what a caller gets to see, a file decoded. */
async function exported(args: Record<string, unknown>, respond: Answer, env: Record<string, string> = {}) {
  // Starting a server takes most of the time, so calls with the same settings share one.
  if (!h || settings !== JSON.stringify(env)) {
    await h?.close();
    h = await connectHarness({ ...CHARACTERIZATION_ENV, ...env });
    settings = JSON.stringify(env);
  }
  h.recorder.calls.length = 0;
  h.recorder.respondWith(respond);
  const result = await h.client.callTool({
    name: "sap_export_get",
    arguments: { domain: "cloud-integration", ...args },
  });
  const files = result.content.flatMap((part) =>
    part.type === "resource" && "blob" in part.resource ? [Buffer.from(part.resource.blob, "base64")] : [],
  );
  const requests = h.recorder.calls.filter(({ kind }) => kind === "api").length;
  return { isError: result.isError === true, text: textOf(result), files, requests };
}
const shownIn = ({ text, files }: Awaited<ReturnType<typeof exported>>) => [text, ...files.map(String)].join("\n");

const parameters = "/api/v1/IntegrationDesigntimeArtifacts(Id='acme_orders',Version='active')/Configurations";
const partner = "/api/v1/StringParameters(Pid='acme',Id='db_password')";
const ROW = { ParameterKey: "db_password", ParameterValue: SECRET, DataType: "xsd:string" };
const ATOM = `<?xml version="1.0" encoding="utf-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><content><m:properties><d:ParameterKey>db_password</d:ParameterKey><d:ParameterValue>${SECRET}</d:ParameterValue></m:properties></content></entry></feed>`;
/** A key as somebody keeps it in one value. Nothing in it is called a secret. */
const KEY = JSON.stringify({ kty: "oct", kid: "1", k: SECRET });
const ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x08, 0x00, ...Buffer.from(SECRET), 0xff]);

describe("data in another form than JSON", () => {
  const DATA: ReadonlyArray<[what: string, args: Record<string, unknown>, respond: Answer]> = [
    ["a single value", { path: `${partner}/Value/$value` }, answer(SECRET, "text/plain")],
    ["one without a type", { path: `${partner}/Value/$value` }, answer(SECRET)],
    ["one in HTML", { path: `${partner}/Value/$value` }, answer(`<html><p>${SECRET}</p></html>`, "text/html")],
    [
      "one in Latin-1",
      { path: `${partner}/Value/$value` },
      answer(Uint8Array.from(Buffer.from(`ü${SECRET}`, "latin1"))),
    ],
    ["one of an integration flow", { path: `${parameters}('db_password')/ParameterValue/$value` }, answer(SECRET)],
    ["an entry that is no file", { path: `${partner}/$value` }, answer(SECRET, "application/octet-stream")],
    [
      "a value in API Management",
      {
        domain: "api-management",
        path: "/apiportal/api/1.0/Management.svc/KeyMapEntryValues(map_name='Payments',name='backend')/value/$value",
      },
      answer(SECRET, "text/plain;charset=utf-8"),
    ],
    ["a value that is JSON itself", { path: `${partner}/Value/$value` }, answer(KEY, "text/plain")],
    ["one that SAP calls JSON", { path: `${partner}/Value/$value` }, answer(KEY, "application/json")],
    // SAP offers JSON and XML for these parameters.
    ["XML", { path: parameters, query: { $format: "xml" } }, answer(ATOM, "application/atom+xml;charset=utf-8")],
    ["XML of a single entry", { path: partner, query: { $format: "xml" } }, answer(ATOM, "application/xml")],
    [
      "XML of the next page",
      { nextLink: "https://cpi.example.test/api/v1/StringParameters?$format=xml&$skiptoken=2" },
      answer(ATOM, "application/atom+xml"),
    ],
    ["a text that only starts like JSON", { path: parameters }, answer(`{ ${SECRET}`, "text/plain")],
    ["a text in JSON", { path: parameters }, answer(JSON.stringify(SECRET), "application/json")],
  ];

  const CALLS = DATA.flatMap(([what, ...call]) => FORMATS.map((format) => [what, format, ...call] as const));

  it.each(CALLS)("isn't returned: %s, asked for as %s", async (_what, format, args, respond) => {
    const refused = await exported({ ...args, format }, respond);
    expect(refused.isError).toBe(true);
    expect(refused.text).toMatch(/^\[INVALID_REQUEST\] This server can't mask secrets in this answer/);
    expect(refused.text).toMatch(/in the format 'json'.* without '\/\$value' .* and without \$format/);
    expect(shownIn(refused)).not.toContain(SECRET);
    expect(refused.files).toEqual([]);
  });

  it.each(CALLS)("is returned if nothing is masked: %s, asked for as %s", async (_what, format, args, respond) => {
    const plain = await exported({ ...args, format }, respond, SHOWN);
    expect(plain.isError, plain.text).toBe(false);
    expect(shownIn(plain)).toContain(SECRET);
  });

  it("can be read as JSON, without the secret", async () => {
    const json = () =>
      Response.json({ d: { results: [ROW, { ParameterKey: "host", ParameterValue: "erp.acme.example" }] } });
    const list = await exported({ path: parameters }, json);
    expect(JSON.parse(list.text)).toMatchObject({
      data: {
        d: { results: [{ ParameterKey: "db_password", ParameterValue: "[REDACTED]" }, { ParameterKey: "host" }] },
      },
    });
    const one = await exported({ path: `${partner}/Value` }, () => Response.json({ d: { Value: SECRET } }));
    expect(JSON.parse(one.text)).toMatchObject({ data: { d: { Value: "[REDACTED]" } } });
  });
});

describe("JSON that SAP calls something else", () => {
  // SAP publishes these as files, and says of one that it is JSON.
  const steps = {
    domain: "open-connectors",
    path: "/elements/api-v2/formulas/instances/executions/7/step-values",
  };
  const body = [
    { key: "getToken.response.body", value: SECRET },
    { key: "getToken.response.code", value: "200" },
  ];

  it.each(["application/octet-stream", "application/vnd.acme.steps+json", "text/plain", undefined])(
    "is returned as the text that it is, without the secret: %s",
    async (type) => {
      const result = await exported(steps, answer(`\r\n ${JSON.stringify(body)}`, type));
      expect(result.isError, result.text).toBe(false);
      const { data } = JSON.parse(result.text) as { data: string };
      expect(JSON.parse(data)).toEqual([{ ...body[0], value: "[REDACTED]" }, body[1]]);
      // No part of the text is passed on unseen. Of two fields with the same name, only the last one is read.
      const twice = await exported(steps, answer(`{"password":"${SECRET}","password":"","id":1}`, type));
      expect(JSON.parse(twice.text)).toMatchObject({ data: '{"password":"","id":1}' });
      const asFile = await exported({ ...steps, format: "binary" }, answer(JSON.stringify(body), type));
      expect(asFile).toMatchObject({ isError: true, files: [] });
      // With this setting nothing is read into it, and nothing is written anew.
      const sent = ` ${JSON.stringify(body, null, 2)}\n`;
      const plain = await exported(steps, answer(sent, type), SHOWN);
      expect(JSON.parse(plain.text)).toMatchObject({ data: sent });
    },
  );
});

describe("JSON in the format `binary`", () => {
  const body = JSON.stringify({ d: { results: [ROW] } });
  const utf16 = Uint8Array.from(Buffer.from(body, "utf16le"));

  it.each<[type: string | undefined, body: string | Uint8Array<ArrayBuffer>]>([
    ["application/json", body],
    ["application/json;odata=verbose;charset=utf-8", body],
    ["application/problem+json", body],
    ["Text/Plain", body],
    ["application/json;charset=utf-16", utf16],
    ["application/octet-stream", body],
    ["application/zip", body],
    [undefined, body],
    [undefined, `\n\t ${body}\r\n`],
    // The type says what it is, also if the start looks like that of a file.
    ...["text/plain", "application/json", "application/atom+xml"].map((type): [string, string] => [
      type,
      `\u0001${SECRET}`,
    ]),
    ...[undefined, "application/octet-stream"].flatMap((type): Array<[string | undefined, typeof utf16]> => [
      [type, utf16],
      [type, Uint8Array.from(Buffer.from(utf16).swap16())],
      [type, Uint8Array.from(Buffer.from(`\ufeff${"\u015fifre: "}${SECRET}`, "utf16le"))],
      // The part that is looked at ends in the middle of a character of four bytes.
      [type, Uint8Array.from(Buffer.from(`${SECRET}${"a\u{1f600}".repeat(1_000)}`, "utf16le"))],
    ]),
  ])("isn't returned, whatever SAP calls it: %s", async (type, sent) => {
    const args = { path: parameters, format: "binary" };
    const refused = await exported(args, answer(sent, type));
    expect(refused).toMatchObject({ isError: true, files: [], requests: 1 });
    expect(refused.text).toMatch(/^\[INVALID_REQUEST\] .* The format 'binary' is for files and payloads\./);
    const plain = await exported(args, answer(sent, type), SHOWN);
    expect(plain.files).toEqual([Buffer.from(sent)]);
  });
});

describe("the value of a field in the format `binary`", () => {
  const utf32 = Buffer.from([...SECRET].flatMap((letter) => [letter.charCodeAt(0), 0, 0, 0]));
  it.each<[what: string, sent: Uint8Array<ArrayBuffer>]>([
    ["in UTF-32", Uint8Array.from(utf32)],
    ["with a control character in front", Uint8Array.from(Buffer.from(`\u0002${SECRET}`))],
    ["in UTF-16 without Latin letters", Uint8Array.from(Buffer.from("\u0448\u0438\u0444\u0440", "utf16le"))],
  ])("isn't taken for a file: %s", async (_what, sent) => {
    for (const path of [`${partner}/Value/$value`, `${partner}/Value/$value/`, `${partner}//Value//%24Value`]) {
      const args = { path, format: "binary" };
      expect(await exported(args, answer(sent))).toMatchObject({ isError: true, files: [], requests: 1 });
      expect((await exported(args, answer(sent), SHOWN)).files).toEqual([Buffer.from(sent)]);
    }
  });

  it("is that behind a name, and not that behind a key", () => {
    expect(
      [
        "/A('1')/Value/$value",
        "/A('1')/Value()/$value",
        "/A/$value",
        "/A/%24VALUE/",
        "https://a.test/B/$value?x=(1)",
      ].map(isFieldValue),
    ).toEqual([true, true, true, true, true]);
    expect(["/A('1')/$value", "/A%281%29/$value", "/A('1')/Value", "$value", "/$value", ""].map(isFieldValue)).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("what is returned the way SAP sends it", () => {
  const flow = "IntegrationDesigntimeArtifacts(Id='acme_orders',Version='active')";
  const CONTENT = [
    ...[flow, `${flow}/Resources(Name='send.groovy',ResourceType='groovy')`, "IntegrationPackages('acme')"],
    ...["CustomTagConfigurations('CustomTags')", "MessageProcessingLogs('AG1')/ErrorInformation"],
    ...["KeystoreEntries('61')/Certificate", "KeystoreEntries('61')/Sshkey", "Keystores('system')/Size"],
    ...["MessageStoreEntries('e1')", "LogFiles(Name='http.log',Application='acme')"],
    ...["BusinessDocuments('d1')/SenderFunctionalAcknowledgement", "DataStores('s')/Entries('e1')"],
    // A file, such as a mapping. In JSON it isn't masked either.
    ...["BinaryParameters(Pid='acme',Id='orders_mapping')/Value", "Partners('acme')/BinaryParameters(Id='m')/Value"],
  ].map((name) => `/api/v1/${name}/$value`);

  it.each([...CONTENT, "/api/v1/MessageProcessingLogs/$count", "/api/v1/$metadata", "/api/v1/%24metadata"])(
    "is that of %s",
    async (path) => {
      for (const format of FORMATS) {
        const result = await exported({ path, format }, answer(`about ${SECRET}`, "text/plain"), withPayloads(true));
        expect(result.isError, result.text).toBe(false);
        expect(shownIn(result)).toContain(SECRET);
      }
    },
  );

  it("is a file that has hardly any text in it, and no control character at its start", () => {
    // What a file holds after its head is as good as random. None of it is a text in UTF-16.
    const bytes = Uint8Array.from({ length: 3_072 }, (_, i) => 0x20 + ((i * 7_919) % 0xd0));
    const file = { contentType: "application/octet-stream", sizeBytes: 3_072, sha256: "" };
    const isText = (start: readonly number[]) =>
      isDataInBinary({ ...file, base64: Buffer.from([...start, ...bytes]).toString("base64") }, flow);
    expect([isText([0, 0x50]), isText([0x50, 0]), isText([])]).toEqual([false, false, true]);
    // Some begin with a text, such as the note in a picture.
    const note = Buffer.from("P5\n# made with care\n".padEnd(2_000, "made with care "));
    expect([isText([...note]), isText([...note, 0, 1])]).toEqual([true, false]);
    // Numbers of two bytes each. In UTF-16 half of them would be letters and signs, and the first ones control characters.
    const numbers = Buffer.from(Uint16Array.from({ length: 200 }, (_, i) => i).buffer);
    for (const sent of [numbers, Buffer.from(numbers).swap16()]) {
      expect(isDataInBinary({ ...file, base64: sent.toString("base64") }, flow)).toBe(false);
    }
  });

  it("is a file at any address, in the format for files", async () => {
    // SAP publishes this one as application/zip.
    const all = { domain: "integration-assessment", path: "/intas/entities/v1/ExportContent" };
    for (const type of ["application/zip", "application/octet-stream", undefined]) {
      const file = await exported({ ...all, format: "binary" }, answer(ZIP, type));
      expect(file.files).toEqual([Buffer.from(ZIP)]);
      const garbled = await exported(all, answer(ZIP, type));
      expect(garbled.text).toMatch(/^\[INVALID_REQUEST\] .* The format 'binary' is for files/);
    }
  });

  it.each<[Format, Answer]>(
    FORMATS.flatMap((format): Array<[Format, Answer]> => [
      [format, () => new Response(null, { status: 204 })],
      [format, answer("", "application/json")],
      [format, answer("")],
    ]),
  )("is an answer without a body: %s", async (format, respond) => {
    for (const path of [parameters, `${partner}/Value/$value`]) {
      const result = await exported({ path, format }, respond);
      expect(result.isError, `${path}: ${result.text}`).toBe(false);
    }
  });

  it("isn't a web page that answers in the place of SAP", async () => {
    const page = answer("<html><head><title>Log on</title></head></html>", "text/html");
    const asJson = await exported({ path: parameters }, page);
    expect(asJson.text).toMatch(/^\[UPSTREAM_INVALID_RESPONSE\] .*Log on/);
    const asFile = await exported({ path: parameters, format: "binary" }, page);
    expect(asFile.text).toMatch(/^\[INVALID_REQUEST\] /);
  });
});

describe("an address that can be read in more than one way", () => {
  const message = "/api/v1/MessageStoreEntries('e1')";
  const value = `${partner}/Value`;
  const keyMap = "/apiportal/api/1.0/Management.svc/KeyMapEntries('Payments')";
  /** What a server takes for the end of a name differs, and so does whether it decodes first or splits first. */
  const UNCLEAR: Array<[path: string, domain?: string]> = [
    ...[`${message}/$value;v=1`, `${message}/$value/;v=1`, `${message}/;v=1/$value`, `${message}/$value%3Bv=1`],
    ...["/api/v1/MessageStoreEntries;v=1('e1')/$value", `${value};v=1`, `/api/v1/StringParameters;v=1(Id='db')/Value`],
    // What looks like a key hides the parts behind it.
    ...[
      `${message};a=(/$value;b=)`,
      `${message};a=%28/$value;b=%29`,
      `${message};(/$value;)`,
      `${message};a(/$value;b)`,
    ],
    ...["/api/v1/;a=('/MessageStoreEntries('e1')/$value;b=')", "/api/v1/;a=('/StringParameters(Id='db');b=')/Value"],
    ...["/api/v1/Any('/..;/MessageStoreEntries('e1');')/$value", "/api/v1/(';/MessageStoreEntries('e1')/$value;b=')"],
    // Some servers go up at these.
    ...[`${message}/$value/.;v=1`, `${message}/$value/x/..;v=1`, "/api/v1/..;/..;/other/service"],
    // A slash in a key.
    ...["/api/v1/DataStoreEntries(Id='a/b',Type='')/$value", "/api/v1/DataStoreEntries%28Id=%27a/b%27%29/$value"],
    // Decoded more than once.
    ...[`${message}/%2524value`, "/api/v1/Any('%252F..%252fMessageStoreEntries('e1')%252F$value;')"],
    ...["/api/v1/Any('%25252Fx')", "/api/v1/Any('..%255CMessageStoreEntries')"],
    // Ended at a zero.
    ...[`${message}/$value%00`, `${message}/$val%09ue`, `${message}/$value%7F`],
    ...["%00", "%1f", "%7F"].map((end) => `/api/v1/MessageStoreEntries${end}('e1')/$value`),
    // Decoded, and read once more.
    ...[`${message}/$value%3Fx`, `${message}/$value%23x`, `${value}%3Fx`, `${value}%23x`],
    // A word of OData with something next to it or behind it.
    ...[`${message}/x.$value`, `${message}/%EF%BB%BF$VALUE`, `${message}/$value/x`, `${message}/%24Value/$value`],
    ...[`${message}/('x')$value`, `${message}/%28'x'%29$value`, `${value}/()$value`],
    ...[
      `${message}/$value()`,
      `${message}/$value(1)`,
      `${message}/$value%20x`,
      `${message}/$value%C2%A0`,
      `${message}/$`,
    ],
  ].map((path): [string] => [path]);
  UNCLEAR.push([`${keyMap};a=(/keyMapEntryValues;b=)`, "api-management"]);
  /** `path` refuses an escaped slash anywhere, and bytes that are no characters. */
  const IN_LINKS = [
    ...[`${message}/$value;a=%2Fx`, `${value}/$value;a=%2FResources%2F$value`, `${value};a=%2FBinaryParameters`],
    ...[`${message}%2F$value`, `${message}%5C$value`, "/api/v1/MessageStoreEntries('a%2Fb')/$value"],
    ...[`${value}/$value%2FResources%2F$value`, "/api/v1/MessageStoreEntries('e1')/$value%2"],
    // Some old servers read a dot or a slash there.
    ...["/api/v1/%C0%AE%C0%AE/other", `${message}%c0%af$value`, "/api/v1/Any('..%C1%9CMessageStoreEntries')"],
  ];
  const hostOf = (domain?: string) => (domain ? "https://apim.example.test" : "https://cpi.example.test");

  const ALL = [
    ...UNCLEAR.flatMap(([path, domain]) => [
      { path, domain },
      { nextLink: hostOf(domain) + path, domain },
    ]),
    ...IN_LINKS.map((path) => ({ nextLink: hostOf() + path, domain: undefined })),
  ];

  it.each(FORMATS.flatMap((format) => ALL.map((where) => ({ format, ...where }))))(
    "isn't sent, whatever is allowed: %j",
    async ({ domain, ...args }) => {
      const env = args.format === "json" ? {} : { ...withPayloads(true), ...SHOWN };
      const respond = answer(JSON.stringify({ value: SECRET }));
      const { text, requests } = await exported({ ...(domain && { domain }), ...args }, respond, env);
      const which = "path" in args ? "path" : "nextLink";
      expect(text).toContain(
        `[INVALID_REQUEST] ${which} can be read in more than one way. Between two slashes, write a name`,
      );
      expect(requests).toBe(0);
    },
  );

  it("is none that has such a character in its key, or a name of somebody's own", () => {
    for (const path of [
      "/api/v1/StringParameters(Pid='a;b',Id='it''s;(1)%3B%25%252A$value')/Value",
      "/elements/api-v2/hubs/crm/O'Brien%20&%20S%C3%B6hne%20(2)%20(new)%C3%A0/1.5",
      "/api/v1/A('%E1%BB%87')/%E0%A4%B9",
      "/elements/api-v2/hubs/crm/Copy%20(1)/Acme%20Inc.",
      "https://cpi.example.test/api/v1/A(1)?$filter=Id eq 'a/b;c(' and x%2Fy",
      "//",
    ]) {
      expect(isClear(path), path).toBe(true);
    }
  });
});

describe("the names in an address", () => {
  it.each<[address: string, names: string[]]>([
    ["/api/v1/StringParameters(Pid='acme',Id='db')/Value/$value", ["api", "v1", "StringParameters", "Value", "$value"]],
    ["https://cpi.example.test/a/B(1)?$filter=C('d')/E#/f", ["a", "B"]],
    ["RuntimeParameters/PROXY", ["RuntimeParameters", "PROXY"]],
    ["//a//b/", ["a", "b"]],
    ["/a/b(';')/c('it''s (1)')/%24g", ["a", "b", "c", "$g"]],
    // An escaped slash belongs to what it stands in.
    ["/A('x%2Fy')/b%2Fc/d%2", ["A", "b/c", "d%2"]],
    ["/A%28'1'%29/c(1%3F)/d", ["A", "c", "d"]],
    [
      "/api/1.0/Management.svc/Container.Set('a.b')/x.y.$value",
      ["api", "1.0", "Management.svc", "Container.Set", "x.y.$value"],
    ],
    ["/;v=1/a;v=1/b", ["a", "b"]],
    ["https://", []],
    ["", []],
  ])("are those without keys: %s", (address, names) => {
    expect(namesIn(address)).toEqual(names);
  });

  it("are found in any text within a moment", () => {
    for (const part of ["(", "('", "(''", "('a(", ";", "%2f", "/", "(a", ")"]) {
      const started = performance.now();
      const address = part.repeat(200_000);
      expect([namesIn(address), isClear(address)].length).toBe(2);
      expect(performance.now() - started, part).toBeLessThan(1_000);
    }
  });

  it("decide on a payload", async () => {
    for (const path of [
      "/api/v1/MessageStoreEntries('a;b(c')/$value",
      "/api/v1/MessageStoreEntries('it''s')/$value/",
      "/api/v1/messagestoreentries(%27a%3Bb%27)//%24VALUE",
      // Some servers leave out spaces at the ends of a name.
      "/api/v1/MessageStoreEntries('e1')/$value%20",
      "/api/v1/MessageStoreEntries('e1')/%20$value",
      "/api/v1/MessageStoreEntries('e1')/%20/$value",
      "/api/v1/%20MessageStoreEntries%20('e1')/$value",
    ]) {
      for (const args of [{ path }, { nextLink: `https://cpi.example.test${path}` }]) {
        const { text, requests } = await exported(args, answer(SECRET), withPayloads(false));
        expect([text, requests], path).toEqual([expect.stringMatching(/^\[PAYLOAD_ACCESS_DISABLED\] /), 0]);
        expect((await exported(args, answer(SECRET), withPayloads(true))).text, path).toContain(SECRET);
      }
    }
    expect(isPayloadPath("/api/v1/StringParameters(Pid='MessageStoreEntries;',Id='x')/Value/$value")).toBe(false);
  });

  it("decide on a payload in doubt as well", async () => {
    for (const name of ["Container.MessageStoreEntries", "com.acme.Variables", "Entries.json", "LogFiles."]) {
      const path = `/api/v1/${name}('a.b')/$value`;
      const { text, requests } = await exported({ path }, answer(SECRET), withPayloads(false));
      expect([text, requests], path).toEqual([expect.stringMatching(/^\[PAYLOAD_ACCESS_DISABLED\] /), 0]);
      // It makes no exception from the masking then.
      const allowed = await exported({ path }, answer(SECRET), withPayloads(true));
      expect(allowed, path).toMatchObject({ isError: true, requests: 1 });
      expect(allowed.text, path).not.toContain(SECRET);
    }
  });

  it("decide on a secret", async () => {
    for (const path of [
      "StringParameters(Pid='a;b',Id='db(1)''s;')/Value",
      "/StringParameters%28Id='db'%29/Value/",
      "Container.StringParameters(Pid='acme',Id='db')/Value",
      // What holds files makes an exception only with its very name.
      "StringParameters(Pid='acme',Id='db')/Value.BinaryParameters",
      "StringParameters.BinaryParameters(Pid='acme',Id='db')/Value",
    ]) {
      const { text } = await exported({ path: `/api/v1/${path}` }, () => Response.json({ d: { Value: SECRET } }));
      expect(JSON.parse(text), path).toMatchObject({ data: { d: { Value: "[REDACTED]" } } });
    }
  });

  it("don't make data of a key that has the name of a file", () => {
    for (const path of [
      "/api/v1/StringParameters(Pid='acme',Id='Certificate')/Value/$value",
      "/api/v1/StringParameters(Pid='acme',Id='Certificate')/$value",
      "/api/v1/KeystoreEntries('Certificate')/$value",
      "/api/v1/Certificate/Value/$value",
      "/api/v1/$metadata/Value/$value",
      "/api/v1/$value",
      "/$value",
      "/api/v1/Value/$value",
      "/api/v1/BinaryParameters(Pid='acme',Id='m')/ContentType/$value",
      "/api/v1/Partners('BinaryParameters')/Value/$value",
      // Some servers leave out what stands behind a dot.
      "/elements/api-v2/instances/7/configuration.$metadata",
      "/api/v1/StringParameters(Pid='acme',Id='m')/Value.$count",
      "/api/v1/StringParameters(Pid='acme',Id='m')/Value.Entries/$value",
      "/api/v1/KeystoreEntries.Certificate/$value",
      "/api/v1/KeystoreEntries.IntegrationDesigntimeArtifacts/$value",
      "/api/v1/StringParameters.BinaryParameters(Pid='acme',Id='m')/Value/$value",
      "https://",
      "",
    ]) {
      expect(isContentPath(path), path).toBe(false);
    }
  });
});
