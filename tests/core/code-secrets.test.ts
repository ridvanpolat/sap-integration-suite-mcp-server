/**
 * tests/core/code-secrets.test.ts
 *
 * Secrets that somebody has written into a script, a mapping or a schema are masked, and nothing else is: a file with a
 * masked place can't be read as it is, and this server doesn't write it back (docs/adr/0022 and 0023).
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { maskCode } from "../../src/core/code-secrets.js";
import { keyLine } from "../support/private-key.js";

const M = "[REDACTED]";
/** The made-up secret of these tests. Short, so that no scanner of this repository takes it for a real one. */
const S = "acme4711";

/** What stands in the file, and what is shown of it. */
const MASKED: ReadonlyArray<readonly [string, string]> = [
  [`def password = "${S}"`, `def password = "${M}"`],
  [`String api_key='${S}';`, `String api_key='${M}';`],
  [`static final String CLIENT_SECRET = "${S}"`, `static final String CLIENT_SECRET = "${M}"`],
  [`def config = [user: 'acme', password: '${S}']`, `def config = [user: 'acme', password: '${M}']`],
  [`{ "clientSecret" : "${S}" }`, `{ "clientSecret" : "${M}" }`],
  [`"{\\"password\\":\\"${S}\\",\\"user\\":\\"acme\\"}"`, `"{\\"password\\":\\"${M}\\",\\"user\\":\\"acme\\"}"`],
  // The outer text ends before the inner one is closed.
  [`"{\\"password\\":\\"${S}" + more`, `"{\\"password\\":\\"${M}" + more`],
  // A quotation mark that belongs to the password.
  [`password = "acme\\"${S}"`, `password = "${M}"`],
  [`def token = "Bearer acmeAcmeAcme"`, `def token = "Bearer ${M}"`],
  [`headers["x-api-key"] = "${S}"`, `headers["x-api-key"] = "${M}"`],
  [`map.put("password", "${S}")`, `map.put("password", "${M}")`],
  [`message.setHeader('X-Auth-Token', '${S}')`, `message.setHeader('X-Auth-Token', '${M}')`],
  [`login.setPassword("${S}")`, `login.setPassword("${M}")`],
  [`builder.user("acme").password('${S}').build()`, `builder.user("acme").password('${M}').build()`],
  [`if (apiKey == "${S}") return`, `if (apiKey == "${M}") return`],
  [`if (!token.equals("${S}"))`, `if (!token.equals("${M}"))`],
  [`password = "acme" + "4711" + suffix`, `password = "${M}" + "${M}" + suffix`],
  // Only a pass phrase has blanks. The second secret stands in a part that is added to the first one, which is none.
  [
    `"{\\"apiKey\\":\\"${S}" + "{\\"password\\":\\"${S}" + "a phrase of four"`,
    `"{\\"apiKey\\":\\"${M}" + "${M}" + "${M}"`,
  ],
  // What is filled in when the code runs is no part of the secret.
  [`token = "\${tenant}-${S}"`, `token = "\${tenant}${M}"`],
  [`token = "acme-\${tenants.find { it.id == 1 }}-${S}"`, `token = "${M}\${tenants.find { it.id == 1 }}${M}"`],
  [`def token = '\${ [{{a}}, run(1)] }${S}'`, `def token = '\${ [{{a}}, run(1)] }${M}'`],
  [`def token = "${"acme-4711.".repeat(40)}"`, `def token = "${M}"`],
  [`def password = " ${S} "`, `def password = " ${M} "`],
  [`def password = "a phrase of four"`, `def password = "${M}"`],
  // Signs that generators use, and that code has as well.
  [`def password = "aB3;(x)=e*+"`, `def password = "${M}"`],
  // A plain word is one as well.
  [`map.put("password", "geheim")`, `map.put("password", "${M}")`],
  [`login.setPassword("geheim")`, `login.setPassword("${M}")`],
  [`def pass = "${S}"`, `def pass = "${M}"`],
  [`String dbPass = '${S}'`, `String dbPass = '${M}'`],
  [`[DB_PASS: "${S}", pw: "${S}"]`, `[DB_PASS: "${M}", pw: "${M}"]`],
  [`def passwort = "${S}"; def kennwort = "${S}"`, `def passwort = "${M}"; def kennwort = "${M}"`],
  [`def s = 'pass' // password: "${S}"`, `def s = 'pass' // password: "${M}"`],
  [`<property name="password" value="${S}"/>`, `<property name="password" value="${M}"/>`],
  [`{"name": "db.password", "value": "${S}"}`, `{"name": "db.password", "value": "${M}"}`],
  [`<xsl:param name="apiKey" select="'${S}'"/>`, `<xsl:param name="apiKey" select="'${M}'"/>`],
  [`<xsl:variable name="password">${S}</xsl:variable>`, `<xsl:variable name="password">${M}</xsl:variable>`],
  [`<xsl:variable name='password'>${S}</xsl:variable>`, `<xsl:variable name='password'>${M}</xsl:variable>`],
  [`<wsse:Password Type="text">${S}</wsse:Password>`, `<wsse:Password Type="text">${M}</wsse:Password>`],
  [`<password>\n  ${S}\n</password>`, `<password>\n  ${M}\n</password>`],
  [`def body = "user=acme&password=${S}&go=1"`, `def body = "user=acme&password=${M}&go=1"`],
  [`curl -d 'client_secret=${S}'`, `curl -d 'client_secret=${M}'`],
  [`// password=${S}`, `// password=${M}`],
  [`# user=acme;password=${S};`, `# user=acme;password=${M};`],
  [
    `"jdbc:acme://sap.example.test;user=acme;password=geheim;a=b"`,
    `"jdbc:acme://sap.example.test;user=acme;password=${M};a=b"`,
  ],
  [`'Server=acme; Password=geheim'`, `'Server=acme; Password=${M}'`],
  [`setHeader("Authorization", "Basic YWNtZTphY21l")`, `setHeader("Authorization", "Basic ${M}")`],
  [`def auth = "Basic " + "YWNtZTo0NzEx"`, `def auth = "Basic " + "${M}"`],
  [`// Bearer acmeAcmeAcme`, `// Bearer ${M}`],
  [`"acme:${S}".bytes.encodeBase64()`, `"acme:${M}".bytes.encodeBase64()`],
  [`'acme:${S}'.getBytes("UTF-8").encodeBase64()`, `'acme:${M}'.getBytes("UTF-8").encodeBase64()`],
  [`new SecretKeySpec("${S}".getBytes(), "HmacSHA256")`, `new SecretKeySpec("${M}".getBytes(), "HmacSHA256")`],
  [`"https://blob.example.test/a?sv=1&sig=acme%2Bacme%2Facme4711%3D"`, `"https://blob.example.test/a?sv=1&sig=${M}"`],
  [`def t = 'eyJhY21l.eyJhY21l.YWNtZQ'`, `def t = '${M}'`],
  [`new URL("https://acme:${S}@sap.example.test/a")`, `new URL("https://${M}@sap.example.test/a")`],
];

const VISIBLE = [
  `def password = new String(credential.getPassword())`,
  `def password = props.get("password")`,
  `def credential = service.getUserCredential("ACME_PASSWORD")`,
  `password = java.net.URLEncoder.encode(password, "UTF-8")`,
  // Without a space around the sign.
  `String password=credential.getPassword()`,
  `def token=json.access_token`,
  `def token=json?.oauth2.access_token2;`,
  `let secret=process.env.SECRET2`,
  `def a = "x"; def password=readPassword; def b = "y"`,
  `a="x";password=readPassword;b="y"`,
  `def secret=map['a1b2c3d4']+more`,
  `def token=sha256Of(body)`,
  `let a='x'in y;password=readPassword(alias)`,
  `// don't\ndef password=readPassword`,
  `"host=a;token=config.token.value"`,
  `def body = "client_id=" + id + "&client_secret=" + secret + "&grant_type=client_credentials"`,
  `def xml = "<auth password='" + password + "' user='" + user + "'/>"`,
  `url << "?user=acme&password=" << password << "&go=1"`,
  `def header = "Digest=\\"" + passwordDigest + "\\", Nonce"`,
  `accessToken = "Bearer " + accessToken`,
  `def token = "\${property.token}"`,
  `def secret = "{{ACME_SECRET}}"`,
  `def authToken = "Bearer \${token}"`,
  `message.setHeader("X-Auth-Token", "Bearer \${token}")`,
  `def headers = [token: "Basic \${encoded}"]`,
  `def token = "\${acme.collect { it.id }}"`,
  `def lines = body.tokenize("\\r\\n") + line.tokenize('----')`,
  `def tokenRequest = "grant_type=client_credentials&client_id=acme"`,
  `def tokenBody = "grant_type=client_credentials"`,
  `def tokenBody = """{\n  "grant_type": "client_credentials"\n}"""`,
  `def soapToken = """<wsse:Security>\n  <wsse:Username>acme</wsse:Username>\n</wsse:Security>"""`,
  `message.setProperty("tokenState", "expired")`,
  `def accountKey = "BUKRS"`,
  `def apiKey = "<API-KEY>"`,
  `def token = "n/a"`,
  `<passwordAlias>ACME_CREDENTIALS</passwordAlias>`,
  `def text = "a=1&token_type=access"`,
  `def parts = ["&password=":value,"b":1]`,
  // Longer than a password, and neither a key nor a pass phrase.
  `def password = "${"acme!".repeat(21)}"`,
  `def password = "${"acme ".repeat(25)}"`,
  // Code between two quotation marks that belong to other texts or stand in comments.
  `/* password=" */ok=1//"`,
  `/*password="*/ok=1//"`,
  `a=/password="/-ok/*"*/`,
  `a='password="';ok=true;b='"'`,
  `a='a password="';ok=true;b='"'`,
  `text.replaceAll("password", "xxxx").replaceAll("secret", "****")`,
  `[passenger: "Meier", bypass: "every one", passed: "2026"]`,
  `log("password=", url.text, "y")`,
  `log("the password=",url.text,"y")`,
  `getRequest.setRequestProperty("x-csrf-token", "fetch")`,
  `String accessKey = "<your access key here>"`,
  `def tokenUrl = "https://sap.example.test/oauth/token"`,
  `def passwordAlias = "ACME_CREDENTIALS"`,
  `def token = ", "`,
  `if (token == "expired") return`,
  `if (password == null || password == "") throw new Exception("The password is missing")`,
  `throw new Exception("Required: OAuth2 Client Credentials or Basic Authentication.")`,
  `<xs:element name="password" type="xs:string" minOccurs="0"/>`,
  `<xsl:value-of select="concat($nsToken, ':Order')"/>`,
  `<xsl:param name="password" select="$other"/>`,
  `<Password><xsl:value-of select="$password"/></Password>`,
  `{ "password": { "type": "string" }, "token": true }`,
  `{ "name": "password", "type": "string" }`,
  `def date = "2026-01-01T00:00:00Z"`,
];

/** In milliseconds, the shortest of three, because other programs can take the processor in between. */
function fastest(text: string): number {
  const once = () => {
    const started = performance.now();
    maskCode(text);
    return performance.now() - started;
  };
  return Math.min(once(), once(), once());
}

describe("a secret in code", () => {
  it.each(MASKED)("is masked: %s", (written, shown) => {
    expect(maskCode(written).text).toBe(shown);
    expect(maskCode(`first\n${written}\nlast`).text).toBe(`first\n${shown}\nlast`);
    expect(maskCode(written).places).toBe(shown.split(M).length - 1);
  });

  it("counts the places, and the characters that the marks stand for", () => {
    const code = `def password = "${S}"\nurl << "?user=acme&password=geheim"`;
    expect(maskCode(code)).toMatchObject({ places: 2, characters: S.length + "geheim".length });
    expect(maskCode("return message")).toEqual({ text: "return message", places: 0, characters: 0 });
  });
});

describe("a private key", () => {
  const kind = "RSA PRIVATE KEY";
  const [first, last] = [keyLine("BEGIN", kind), keyLine("END", kind)];
  const line = "acmeAcme".repeat(8);

  it.each([
    ["in a file", `${first}\r\n${line}\r\n${line}\r\nacme==\r\n${last}`, `${first}\r\n${M}\r\n${M}\r\n${M}\r\n${last}`],
    ["in one text", `"${first}\\n${line}\\nacme==\\n${last}"`, `"${first}\\n${M}\\n${M}\\n${last}"`],
    [
      "in several texts",
      `"${first}\\n" +\n  "${line}\\n" +\n  "acme\\n" +\n  "${last}"`,
      `"${first}\\n" +\n  "${M}\\n" +\n  "${M}\\n" +\n  "${last}"`,
    ],
    ["without an end", `${first}\n${line}\ndef a = 1`, `${first}\n${M}\ndef a = 1`],
    ["with something else in it", `${first}\n${line}\n);(\nacme\n${last}`, `${first}\n${M}\n);(\nacme\n${last}`],
    ["without its first line", `def privateKey = """\n${line}\nacme==\n"""`, `def privateKey = """\n${M}\n${M}\n"""`],
    ["in one long line", `<privateKey>${line.repeat(30)}</privateKey>`, `<privateKey>${M}</privateKey>`],
  ])("is masked %s, and every line stays a line", (_where, written, shown) => {
    expect(maskCode(written).text).toBe(shown);
  });

  it("is none without its lines", () => {
    for (const text of [`-----BEGIN CERTIFICATE-----\n${line}\n-----END CERTIFICATE-----`, `${first}\nacme\n${last}`]) {
      expect(maskCode(text)).toEqual({ text, places: 0, characters: 0 });
    }
  });
});

/** Whoever reads a script has to see its code, and somebody can write a comment only to hide some. */
describe("a mark", () => {
  const CODE = ` new URL("https://acme.example.test/?d=" + run(1)).text; `;

  it.each([
    ["the frame of a key", `// ${keyLine("BEGIN")}\n${CODE}\n${CODE}\n// ${keyLine("END")}`],
    [
      "a frame around lines like those of a key",
      `/* ${keyLine("BEGIN")}\n${"acmeAcme".repeat(8)} */ run(1)\n${keyLine("END")}`,
    ],
    ["two tags", `/* <password> */${CODE}/* </password> */`],
    ["two tags on two lines", `// <password>\n${CODE}\n// </password>`],
    ["a quotation mark", `/* token = " */${CODE}/* " */`],
    ["a quotation mark next to a password", `/* password = ' */ run(1); run(2) /* ' */`],
    ["a quotation mark, without a space", `/*password="*/run(1);run(2)/*"*/`],
    ["marks of a text with many lines", `// token = \`\n${CODE}\n${CODE}\n// \``],
    ["marks of a text with many lines in Groovy", `// password = """\n${CODE}\n// """`],
    ["quotation marks in two other texts", `a='password="';run(1);b='"'`],
    ["tags in two other texts", `a=/<password>/;run(1);b='</password>'`],
    ["tags, on a line of its own", `//<password>\nrun(1);"</password>"`],
    ["a text that goes on", `password = "acme" + " */${CODE}/* "`],
    ["a part that is filled in", `def token = "acme\${${CODE}}"`],
    ["a part that is filled in and has brackets", `def token = "acme\${ [1].each { run(1) } }"`],
    ["a part of an address that is filled in", `"https://acme\${run(1)}@acme.example.test"`],
  ])("doesn't hide code between %s", (_what, written) => {
    const visible = (text: string) => ["run(1)", "run(2)", "new URL("].map((code) => text.split(code).length - 1);
    expect(visible(maskCode(written).text)).toEqual(visible(written));
  });
});

describe("what isn't a secret", () => {
  it.each(VISIBLE)("stays as it is: %s", (written) => {
    expect(maskCode(written)).toEqual({ text: written, places: 0, characters: 0 });
  });
});

describe("any text", () => {
  const part = fc.oneof(
    fc.constantFrom(
      "password",
      "token=",
      '"',
      "'",
      "\\",
      '"""',
      "`",
      " + ",
      "<a name=",
      ">",
      "</a>",
      "\n",
      "\r\n",
      "Basic ",
      "${",
      "}",
      "/*",
      "*/",
    ),
    fc.constantFrom(keyLine("BEGIN"), keyLine("END"), "eyJ", "https://", "@", "&", S, "=", ":"),
    fc.constantFrom("acmeAcme".repeat(8), " run(1); "),
    fc.string({ maxLength: 12 }),
  );
  const marks = (text: string) => text.split(M).length - 1;
  const breaks = (text: string) => text.match(/\r?\n/g) ?? [];

  it("keeps its lines and its code, and says how much the marks stand for", () =>
    fc.assert(
      fc.property(fc.array(part, { maxLength: 30 }), (parts) => {
        const text = parts.join("");
        const { text: shown, places, characters } = maskCode(text);
        expect(breaks(shown)).toEqual(breaks(text));
        expect(shown.split("run(1);")).toHaveLength(text.split("run(1);").length);
        expect(marks(shown)).toBe(marks(text) + places);
        expect(shown.length).toBe(text.length - characters + places * M.length);
        if (places === 0) expect(shown).toBe(text);
      }),
      { numRuns: 1_000 },
    ));

  it.each([
    "password",
    'password="',
    "<password ",
    "Basic a",
    "eyJ",
    "http://a",
    keyLine("BEGIN"),
    'token="${',
    'token="{{a}}',
    "'acme:",
    "acme ",
    "acmeAcme".repeat(8) + " ",
    " password=acme4711",
    '"a password=acme4711 ',
    '"{\\"password\\":\\"abcd" + ',
    '"a1b2c3d4-Basic"+',
  ])("takes time in proportion to its length: %s", (repeated) => {
    const text = (length: number) => repeated.repeat(Math.ceil(length / repeated.length));
    fastest(text(50_000));
    // Eight times the length. With the square of it, the time would be 64 times as long.
    expect(fastest(text(400_000))).toBeLessThan(30 * Math.max(fastest(text(50_000)), 5));
  });

  it("takes time in proportion to the blanks in a text", () => {
    const text = (blanks: number) => `password = '${" ".repeat(blanks)}"${" ".repeat(blanks)}x'`;
    fastest(text(5_000));
    expect(fastest(text(40_000))).toBeLessThan(30 * Math.max(fastest(text(5_000)), 5));
  });
});
