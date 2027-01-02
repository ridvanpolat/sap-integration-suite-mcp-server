/**
 * tests/core/access-and-redaction.test.ts
 *
 * Access classification, scope hierarchy, the per-call authorization step and
 * the redaction helpers.
 */

import { describe, it, expect } from "vitest";
import { z } from "zod";
import {
  DEFAULT_SCOPES,
  classifyAccess,
  deriveAnnotations,
  expandScopes,
  scopeSatisfied,
  type AccessSpec,
} from "../../src/core/access.js";
import { authorizeCall, DEFAULT_TOOL_POLICY, runToolCall, defineTool } from "../../src/core/tools.js";
import {
  isSensitiveKey,
  markedArguments,
  NOT_SHOWN,
  maskCredentials,
  namesSecret,
  REDACTED,
  redactSensitive,
  redactUrl,
  sanitizeHeaders,
} from "../../src/core/redaction.js";
import type { SapApiClient } from "../../src/core/apiClient.js";
import type { McpToolResult } from "../../src/core/errors.js";

const actionSpec: AccessSpec = { field: "action", actions: { get: "read", create: "write", delete: "destructive" } };

describe("access classification", () => {
  it("classifies by dispatch field and fails safe for unknown actions", () => {
    expect(classifyAccess(actionSpec, { action: "get" })).toBe("read");
    expect(classifyAccess(actionSpec, { action: "delete" })).toBe("destructive");
    expect(classifyAccess(actionSpec, { action: "unknown" })).toBe("destructive");
    expect(classifyAccess(actionSpec, {})).toBe("destructive");
    // Names that every object has are no actions of the tool.
    for (const action of ["constructor", "toString", "__proto__"]) {
      expect(classifyAccess(actionSpec, { action }), action).toBe("destructive");
    }
  });

  it("derives annotations", () => {
    expect(deriveAnnotations({ level: "read" })).toEqual({ readOnlyHint: true, openWorldHint: false });
    expect(deriveAnnotations(actionSpec, { idempotent: false, openWorld: true })).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(deriveAnnotations({ level: "write" })).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it("applies the scope hierarchy destructive ⊇ write ⊇ read", () => {
    expect(expandScopes(["sap.destructive"], DEFAULT_SCOPES).sort()).toEqual([
      "sap.destructive",
      "sap.read",
      "sap.write",
    ]);
    expect(scopeSatisfied("read", ["sap.write"], DEFAULT_SCOPES)).toBe(true);
    expect(scopeSatisfied("write", ["sap.read"], DEFAULT_SCOPES)).toBe(false);
    expect(scopeSatisfied("destructive", ["sap.write"], DEFAULT_SCOPES)).toBe(false);
    expect(scopeSatisfied("destructive", ["sap.destructive"], DEFAULT_SCOPES)).toBe(true);
  });
});

describe("per-call authorization", () => {
  const readOnly = { ...DEFAULT_TOOL_POLICY, profile: "read-only" as const };
  const scoped = { ...DEFAULT_TOOL_POLICY, enforceScopes: true };

  it("blocks non-read calls in the read-only profile", () => {
    expect(authorizeCall("t", "read", "get", readOnly, undefined)).toBeUndefined();
    expect(authorizeCall("t", "write", "create", readOnly, undefined)?.content[0]?.text).toMatch(
      /^\[FORBIDDEN_BY_PROFILE\]/,
    );
  });

  it("requires the scope of the classified level when scopes are enforced", () => {
    expect(authorizeCall("t", "read", undefined, scoped, ["sap.read"])).toBeUndefined();
    expect(authorizeCall("t", "destructive", "delete", scoped, ["sap.write"])?.content[0]?.text).toContain(
      '"sap.destructive"',
    );
    expect(authorizeCall("t", "read", undefined, scoped, undefined)?.content[0]?.text).toMatch(
      /^\[INSUFFICIENT_SCOPE\]/,
    );
  });

  it("rejects before resolving the client or calling the handler", async () => {
    let resolved = 0;
    let called = 0;
    const tool = defineTool({
      name: "t",
      description: "d",
      inputSchema: { action: z.string() },
      identifiers: {},
      access: actionSpec,
      handler: () => {
        called++;
        return Promise.resolve({ content: [] });
      },
    });
    const result = await runToolCall(
      tool,
      { action: "delete" },
      {},
      {
        resolveClient: () => {
          resolved++;
          return {} as SapApiClient;
        },
        policy: readOnly,
      },
    );
    expect(result.isError).toBe(true);
    expect(resolved).toBe(0);
    expect(called).toBe(0);
  });
});

describe("the structured form of a result", () => {
  const tool = defineTool({
    name: "t",
    description: "d",
    inputSchema: {},
    identifiers: {},
    access: { level: "read" },
    redactKeys: ["pin"],
    handler: (_args, ctx) => {
      const found = { user: "shop", password: "hunter2", pin: "1234" };
      return Promise.resolve(ctx.ok(found, { added: { found }, structured: { item: { untrusted: found } } }));
    },
  });
  const deps = { resolveClient: () => ({}) as SapApiClient };
  const call = async (redactSecrets: boolean) =>
    (await runToolCall(tool, {}, {}, { ...deps, policy: { ...DEFAULT_TOOL_POLICY, redactSecrets } })) as McpToolResult;

  it("masks what the text masks, also in a tool that declares its schema, and in a second text", async () => {
    const masked = { user: "shop", password: REDACTED, pin: REDACTED };
    const result = await call(true);
    expect(result.content.map(({ text }) => JSON.parse(text) as unknown)).toEqual([masked, { found: masked }]);
    expect(result.structuredContent).toEqual({ source: {}, item: { untrusted: masked } });
  });

  it("shows the values when the operator switched masking off", async () => {
    const { content, structuredContent } = await call(false);
    for (const form of [...content, structuredContent]) expect(JSON.stringify(form)).toContain("hunter2");
  });
});

describe("redaction", () => {
  it.each([
    ["password", true],
    ["oauth.api.secret", true],
    ["oauth.user.refresh_token", true],
    ["app_key", true],
    ["client_secret", true],
    ["apiKey", true],
    ["TokenUrl", false],
    ["token_type", false],
    ["$skiptoken", false],
    ["nextPageToken", false],
    ["apiKeyName", false],
    ["name", false],
    ["UserCredentials", false],
  ])("isSensitiveKey(%s) = %s", (key, expected) => {
    expect(isSensitiveKey(key)).toBe(expected);
  });

  it("masks nested values and extra keys without mutating the input", () => {
    const input = { a: { password: "p", list: [{ value: "v", name: "n" }] }, empty: { secret: "" } };
    const out = redactSensitive(input, { extraKeys: ["value"] });
    expect(out).toEqual({ a: { password: REDACTED, list: [{ value: REDACTED, name: "n" }] }, empty: { secret: "" } });
    expect(input.a.password).toBe("p");
    expect(redactSensitive(input, { enabled: false })).toBe(input);
  });

  it("masks the value of a parameter by the name in the field next to it", () => {
    const row = (name: unknown, value: unknown) => ({ ParameterKey: name, ParameterValue: value });
    const plain = [row("Receiver_Address", "https://erp.acme.example"), row("db_password", ""), row("API Key", null)];
    const rows = [row("db_password", "s3cret"), ...plain];
    expect(redactSensitive({ d: { results: rows } })).toEqual({
      d: { results: [row("db_password", REDACTED), ...plain] },
    });
    expect(redactSensitive(rows, { enabled: false })).toBe(rows);
  });

  it.each([
    { Name: "db_password", Value: "tiger" },
    { name: "db_password", value: "tiger" },
    { Key: "db_password", Value: "tiger" },
    { key: "db_password", value: "tiger" },
    { ID: "DB_PASSWORD", IsDefault: false, Value: "tiger" },
    { ID: "4711", Name: "db_password", Value: "tiger" },
    { Name: "db_password", ContentType: "text/plain", Value: "tiger" },
    { Pid: "acme", Id: "db_password", Value: "tiger" },
    { key: "oauth.api.secret", name: "Client", propertyValue: "tiger" },
    { key: "oauth.api.secret", name: "Client", defaultValue: "tiger" },
    // More than a text, as in the body of a message.
    { name: "credentials", value: { user: "anna", pass: "tiger" } },
    { name: "tokens", value: ["tiger", "lion"] },
  ])("masks a value by the name in another field: %j", (row) => {
    const field = Object.keys(row).at(-1)!;
    expect(redactSensitive({ rows: [row] })).toEqual({ rows: [{ ...row, [field]: REDACTED }] });
    expect(redactSensitive({ rows: [row] }, { namesInOtherFields: false })).toEqual({ rows: [row] });
  });

  describe("a value that says nothing about itself", () => {
    const alone = { d: { Value: "tiger" } };
    const typed = (type: string, more: object = {}) => ({ __metadata: { type }, ...more, Value: "tiger" });

    it.each<[address: string, answer: object, masked: boolean]>([
      ["/api/v1/StringParameters(Pid='acme',Id='db_password')/Value", alone, true],
      ["/api/v1/StringParameters(Pid='acme',Id='db_password')/%56alue?x=1", alone, true],
      ["/api/v1/%53tringParameters(Pid='acme',Id='db_password')/Value/", alone, true],
      ["https://cpi.example.test/api/v1/MessageProcessingLogAdapterAttributes('1')/Value", alone, true],
      ["/api/v1/BusinessDocumentProtocolHeaders('1')/Value", alone, true],
      ["/api/v1/CustomTags(Name='x')/Value", alone, true],
      ["/apiportal/api/1.0/Management.svc/EndPointProperties('1')/value", { d: { value: "tiger" } }, true],
      ["/local/api/eic/v1/Components/WORKER/RuntimeParameters/PROXY_PASSWORD/Value", { value: "tiger" }, true],
      ["/local/api/eic/v1/Components/WORKER/RuntimeParameters", { value: [{ Value: "tiger" }] }, true],
      ["/apiportal/api/1.0/Management.svc/KeyMapEntryValues", { d: { results: [{ value: "tiger" }] } }, true],
      ["/api/v1/Partners('acme')/StringParameters?$select=Value", { d: { results: [{ Value: "tiger" }] } }, true],
      // A file, and something else.
      ["/api/v1/BinaryParameters(Pid='acme',Id='token_mapping')/Value", alone, false],
      ["/api/v1/NumberRanges('Orders')/MaxValue", { d: { MaxValue: "tiger" } }, false],
      ["/api/v1/ValMaps('1')/Value", alone, false],
      // What a caller looks for isn't what SAP answers with.
      ["/api/v1/ValMaps?$filter=contains(Id,'/Properties')", { d: { results: [{ Value: "tiger" }] } }, false],
      ["/api/v1/ValMaps(Id='a/Properties')", alone, false],
      ["", alone, false],
    ])("is masked if the address is one of such values: %s", (address, answer, masked) => {
      const shown = JSON.stringify(redactSensitive(answer, { address }));
      expect(shown).toBe(JSON.stringify(answer).replace("tiger", masked ? REDACTED : "tiger"));
    });

    it.each([
      [{ value: 512 }, "/local/api/eic/v1/Components/WORKER/RuntimeParameters/MEMORY_LIMIT/Value"],
      [{ value: true }, "/local/api/eic/v1/Components/WORKER/RuntimeParameters/DEBUG/Value"],
      [{ d: { Value: "" } }, "/api/v1/StringParameters(Pid='acme',Id='db_password')/Value"],
      // The names are there, and the frame of OData 4 has the list in `value`.
      [
        { "@odata.count": 1, value: [{ ID: "CPU_LIMIT", Value: "2" }] },
        "/local/api/eic/v1/Components/WORKER/RuntimeParameters",
      ],
      [{ d: { Pid: "acme", Id: "ADDRESS", Value: "4711" } }, "/api/v1/StringParameters(Pid='acme',Id='ADDRESS')"],
    ])("stays if it can't be a secret, or comes with its name: %j", (answer, address) => {
      expect(redactSensitive(answer, { address })).toEqual(answer);
    });

    it("is known by its address if a row has too little of its own, and by its type if it has one", () => {
      const text = { Id: "db_password", Value: "tiger" };
      const file = { Pid: "acme", Id: "token_mapping", Value: "PHhzbD4=" };
      const read = (row: object, address: string) =>
        redactSensitive({ d: { results: [row] } }, { address }).d.results[0];
      expect(read(text, "/api/v1/StringParameters")).toEqual({ ...text, Value: REDACTED });
      expect(read({ ...text, Id: "ADDRESS" }, "/api/v1/StringParameters")).toEqual({ ...text, Id: "ADDRESS" });
      expect(read(file, "/api/v1/BinaryParameters")).toEqual(file);
      const typedFile = { __metadata: { type: "com.sap.hci.api.BinaryParameter" }, ...file };
      expect(read(typedFile, "/api/v1/StringParameters")).toEqual(typedFile);
      // The last list in an address is the one that the rows are from.
      expect(read(file, "/api/v1/CustomTags('x')/BinaryParameters")).toEqual(file);
    });

    it.each([
      "com.sap.hci.api.StringParameter",
      "com.sap.hci.api.MessageStoreEntryProperty",
      "com.sap.hci.api.MessageProcessingLogAdapterAttribute",
      "com.sap.hci.api.BusinessDocumentProtocolHeader",
      "com.sap.hci.api.OAuth2ClientCredentialCustomParameters",
      "com.sap.hci.api.CustomTag",
      "developer.AttributeType",
    ])("is masked if SAP's type is one of such values: %s", (type) => {
      expect(redactSensitive(typed(type))).toEqual({ ...typed(type), Value: REDACTED });
      // An empty name says as little as none.
      const unnamed = typed(type, { Name: "" });
      expect(redactSensitive(unnamed)).toEqual({ ...unnamed, Value: REDACTED });
    });

    it("has its type in a field in OData 4, where one that can't be a secret has a type of its own", () => {
      const row = (type: string) => ({ "@odata.type": `#com.sap.eic.api.${type}`, Value: "tiger" });
      for (const type of ["RuntimeParameterString", "JobParameterString"]) {
        expect(redactSensitive(row(type)), type).toEqual({ ...row(type), Value: REDACTED });
      }
      for (const type of ["RuntimeParameterLogLevel", "JobParameterDate"]) {
        expect(redactSensitive(row(type)), type).toEqual(row(type));
      }
    });
  });

  it("goes by the next name if the first one is empty", () => {
    const row = { Key: "", Name: "db_password", Value: "tiger" };
    expect(redactSensitive(row)).toEqual({ ...row, Value: REDACTED });
    expect(redactSensitive({ ...row, Name: "order" })).toEqual({ ...row, Name: "order" });
  });

  it("shows how a step of a formula went, whatever the step is called, and not what it sent and got", () => {
    const row = (name: string) => ({ key: name, value: "tiger" });
    const course = ["response.code", "upload.response.code", "request.method", "request.path", "error", "continue"];
    for (const name of course) expect(redactSensitive(row(`getToken.${name}`)), name).toEqual(row(`getToken.${name}`));
    for (const name of ["response.body", "response.headers", "request.headers", "request.query", "request.body"]) {
      expect(redactSensitive(row(`getToken.${name}`)), name).toEqual({ ...row(`getToken.${name}`), value: REDACTED });
    }
    // Without a dot in front, it is a part of the name.
    expect(redactSensitive(row("token_error"))).toEqual({ ...row("token_error"), value: REDACTED });
  });

  it.each([
    [REDACTED, NOT_SHOWN],
    [NOT_SHOWN, REDACTED],
  ] as const)("finds the arguments with %s in place of a value, and not those with %s", (mark, other) => {
    const rows = [
      { Name: "a", Value: "b" },
      { Name: "db_password", Value: mark },
    ];
    for (const [args, names] of [
      [{ value: mark }, ["value"]],
      [{ pid: "acme", parameters: rows }, ["parameters"]],
      [{ payload: JSON.stringify({ user: "anna", password: mark }) }, ["payload"]],
      [{ payload: JSON.stringify({ body: JSON.stringify({ password: mark }) }) }, ["payload"]],
      [{ a: mark, b: "x", c: { d: mark }, e: other }, ["a", "c"]],
      // Somebody's text about such a mark, and no value.
      [{ text: `The password is ${mark} here`, note: `${mark} was left out`, other: undefined, none: null }, []],
    ] as const) {
      expect(markedArguments(args, mark), JSON.stringify(args)).toEqual(names);
    }
  });

  it("leaves the mark of a value that needs payload access, because it says what to do", () => {
    const row = { key: "getToken.response.body", value: NOT_SHOWN, password: NOT_SHOWN };
    expect(redactSensitive(row)).toEqual(row);
  });

  it("goes by the technical name of a setting, not by its label", () => {
    const row = { key: "oauth.user.refresh_interval", name: "Token refresh", propertyValue: "3600" };
    expect(redactSensitive(row)).toEqual(row);
  });

  it("leaves a value alone that can't be a secret, or isn't what the name stands for", () => {
    const rows = [
      // A file. Whoever reads it needs all of it.
      { Pid: "acme", Id: "token_mapping", ContentType: "xsl", Value: "PHhzbD4=" },
      { __metadata: { type: "com.sap.hci.api.BinaryParameter" }, Pid: "acme", Id: "token_mapping", Value: "PHhzbD4=" },
      { __metadata: { type: "com.sap.hci.api.BinaryParameter" }, Value: "PHhzbD4=" },
      { name: "tokens_used", value: 1234 },
      { Name: "is_token_valid", Value: false },
      { key: "use_token", defaultValue: true },
      // The name is there, also if the partner isn't.
      { __metadata: { type: "com.sap.hci.api.StringParameter" }, Id: "ADDRESS", Value: "4711" },
      // `Id` is a number for SAP, except next to `Pid`.
      { Id: "token", Value: { SrcValue: "a", TgtValue: "b" } },
      { Pid: 4711, Id: "token", Value: "4711" },
      // Without a name, and nothing says that it is one of these rows.
      { Pid: "4711", Value: "4711" },
      { Value: "4711" },
      { __metadata: { type: "com.sap.hci.api.ValMaps" }, Value: "4711" },
      { name: ["token"], value: "4711" },
    ];
    expect(redactSensitive({ d: { results: rows } })).toEqual({ d: { results: rows } });
  });

  it("masks the value of a parameter without its name, and leaves other things with such a field alone", () => {
    const value = { ParameterValue: "s3cret" };
    // What SAP sends when a call asks for other fields of a parameter than its name.
    for (const more of [
      {},
      { ParameterKey: null },
      { DataType: "xsd:string", Description: "" },
      { __metadata: { type: "com.sap.hci.api.Configuration" } },
      { "@odata.etag": "1", "ParameterValue@odata.type": "#String" },
    ]) {
      expect(redactSensitive({ ...more, ...value })).toEqual({ ...more, ParameterValue: REDACTED });
    }
    // A message of somebody's business can have the field as well.
    const plant = { ParameterName: "Plant", ParameterValue: "1000" };
    expect(redactSensitive({ order: [plant] })).toEqual({ order: [plant] });
  });

  it("knows the names of credentials that people give to parameters, and what only stands next to one", () => {
    const secret = ["Cookie", "Consumer Key", "consumerKey", "app_key", "Application Key", "ERP-API-Key", "Token"];
    expect(secret.filter((name) => !namesSecret(name))).toEqual([]);
    const harmless = ["Token Lifetime", "token_expiry", "Token Expiration", "Token Validity", "Token URL"];
    // In an integration flow these are aliases, of a user with its password and of an entry in the keystore.
    expect([...harmless, "Credential", "Private Key"].filter(namesSecret)).toEqual([]);
    // What the description of a flow finds by its form is masked as a whole where SAP's rows are shown as they are.
    const row = (name: string, value: string) => ({ ParameterKey: name, ParameterValue: value });
    for (const name of ["Authorization", "Proxy-Authorization", "ERP_authorization"]) {
      expect(redactSensitive(row(name, "Basic YWNtZTphY21l"))).toEqual(row(name, REDACTED));
    }
    expect(redactSensitive(row("Authorization Group", "ORDERS"))).toEqual(row("Authorization Group", "ORDERS"));
  });

  it("masks more names where something is made to be passed on, and no number or switch", () => {
    const secrets = ["secretKey", "aws.secret.key", "accessKey", "account_key", "sharedKey", "signingKey"];
    const others = ["encryptionKey", "secrets", "refreshTokens", "pass", "jwt", "assertion", "signature"];
    const input = Object.fromEntries([...secrets, ...others].map((name) => [name, "s3cret"]));
    const usual = { accessKeyId: "AKIA", keyName: "a", bypass: "no", signatureType: "RSA", compass: "north" };
    const plain = { ...usual, maxTokens: 5, signature: true, secrets: "" };
    const lists = { tokens: ["s3cret"], secrets: { a: "s3cret" } };
    expect(redactSensitive({ input, plain, lists }, { strict: true })).toEqual({
      input: Object.fromEntries(Object.keys(input).map((name) => [name, REDACTED])),
      plain,
      lists: { tokens: REDACTED, secrets: REDACTED },
    });
    // The same names count where they stand in another field.
    for (const name of [...secrets, ...others]) {
      for (const row of [
        { Name: name, Value: "s3cret" },
        { ParameterKey: name, ParameterValue: "s3cret" },
        { Pid: "acme", Id: name, Value: "s3cret" },
      ]) {
        const field = Object.keys(row).at(-1)!;
        expect(redactSensitive(row, { strict: true })).toEqual({ ...row, [field]: REDACTED });
      }
    }
    const named = ["keyName", "bypass", "signatureType", "compass"].map((Name) => ({ Name, Value: "north" }));
    expect(redactSensitive(named, { strict: true })).toEqual(named);
    expect(redactSensitive({ Name: "signing_key", Value: "s3cret" })).toEqual({ Name: "signing_key", Value: "s3cret" });
    // The default for results stays as it was (docs/adr/0008).
    expect(redactSensitive({ input, plain, lists })).toEqual({ input, plain, lists });
  });

  it.each([
    ["https://jo:hunter2@erp.acme.example/api", "https://…@erp.acme.example/api"],
    ["amqps://jo:p/w?x@mq.acme.example", "amqps://jo:p/w?…"],
    ["jo:hunter2@erp.acme.example:22", "…@erp.acme.example:22"],
    ["https://erp.acme.example/api?sap-client=100&apikey=hunter2", "https://erp.acme.example/api?…"],
    ["http://<host>:<port>/idoc?key=hunter2", "http://<host>:<port>/idoc?…"],
    ["/orders?token=hunter2", "/orders?…"],
    ["Server=db;User=jo;Password=hunter2;Pool=5", `Server=db;User=jo;Password=${REDACTED};Pool=5`],
    [
      "Endpoint=sb://acme/;SharedAccessKeyName=root;SharedAccessKey=aHVudGVyMg==",
      `Endpoint=sb://acme/;SharedAccessKeyName=root;SharedAccessKey=${REDACTED}`,
    ],
    [`{"client_secret": "hunter2 and more", "x": 1}`, `{"client_secret": ${REDACTED}, "x": 1}`],
    [`{"password": "p\\"hunter2", "x": 1}`, `{"password": ${REDACTED}, "x": 1}`],
    // The rest of a quotation that was cut.
    [`{"client_secret": "hunter2 and more`, `{"client_secret": ${REDACTED}`],
    ["password='hunter2 and more\\", `password=${REDACTED}`],
    ["pwd: hunter2", `pwd: ${REDACTED}`],
    // Only the words of a compiler are left alone.
    ["unexpected password: hunter2", `unexpected password: ${REDACTED}`],
    ["The unexpected token=hunter2", `The unexpected token=${REDACTED}`],
    ["access token: hunter2", `access token: ${REDACTED}`],
    ["unexpected token: hunter2 @ line 3", `unexpected token: ${REDACTED} @ line 3`],
    ["got an unexpected token: 3f2a9c77 from the service", `got an unexpected token: ${REDACTED} from the service`],
    ["unexpected token: 'hunter two'", `unexpected token: ${REDACTED}`],
    ["unexpected token: abcdef.ghi", `unexpected token: ${REDACTED}`],
    ["unexpected token: abc+def/ghi=", `unexpected token: ${REDACTED}`],
    ["Basic am86aHVudGVyMg==", `Basic ${REDACTED}`],
    ["Authorization: Bearer hunterTwoHunterTwo", `Authorization: Bearer ${REDACTED}`],
    ["x eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl y", `x ${REDACTED} y`],
    ["-----BEGIN PRIVATE KEY-----\nhunter2\n-----END PRIVATE KEY-----", REDACTED],
  ])("maskCredentials(%s)", (text, expected) => {
    expect(maskCredentials(text)).toBe(expected);
    expect(maskCredentials(text)).not.toMatch(/hunter/i);
  });

  it.each([
    "https://erp.acme.example:443/sap/opu/odata/{{Entity}}",
    "https://${header.host}/orders",
    "Basic Authentication",
    "Bearer token",
    "0 0/5 * ? * MON-FRI",
    "jo@acme.example",
    "/orders",
    "ERP_LOGON",
    "tokenUrl=https://login.acme.example/oauth/token",
    "enrich.groovy: 12: unexpected token: } @ line 12, column 3.",
    "Unexpected token: return",
    "unexpected token: -> @ line 3, column 7.",
    "unexpected token: orders.",
    "C:\\acme\\in",
    "",
  ])("leaves %s as it is", (text) => {
    expect(maskCredentials(text)).toBe(text);
  });

  it("redacts URLs and headers", () => {
    expect(redactUrl("https://u:p@host.test/a/b?x=1&y=2&x=3")).toBe("/a/b?x=…&y=…");
    expect(redactUrl("https://host.test/a", { keepOrigin: true })).toBe("https://host.test/a");
    expect(redactUrl("not a url")).toBe("[unparseable URL]");
    expect(sanitizeHeaders({ Authorization: "Bearer x", Accept: "a" })).toEqual({
      Authorization: REDACTED,
      Accept: "a",
    });
  });
});
