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
  // Two rules find the same place.
  [`def token = "Bearer acmeAcmeAcme"`, `def token = "${M}"`],
  [`headers["x-api-key"] = "${S}"`, `headers["x-api-key"] = "${M}"`],
  [`map.put("password", "${S}")`, `map.put("password", "${M}")`],
  [`message.setHeader('X-Auth-Token', '${S}')`, `message.setHeader('X-Auth-Token', '${M}')`],
  [`login.setPassword("${S}")`, `login.setPassword("${M}")`],
  [`builder.user("acme").password('${S}').build()`, `builder.user("acme").password('${M}').build()`],
  [`if (apiKey == "${S}") return`, `if (apiKey == "${M}") return`],
  [`if (!token.equals("${S}"))`, `if (!token.equals("${M}"))`],
  [`password = "acme" + "4711" + suffix`, `password = "${M}" + "${M}" + suffix`],
  [`token = "\${tenant}-${S}"`, `token = "${M}"`],
  [`def s = 'pass' // password: "${S}"`, `def s = 'pass' // password: "${M}"`],
  [`<property name="password" value="${S}"/>`, `<property name="password" value="${M}"/>`],
  [`{"name": "db.password", "value": "${S}"}`, `{"name": "db.password", "value": "${M}"}`],
  [`<xsl:param name="apiKey" select="'${S}'"/>`, `<xsl:param name="apiKey" select="'${M}'"/>`],
  [`<xsl:variable name="password">${S}</xsl:variable>`, `<xsl:variable name="password">${M}</xsl:variable>`],
  [`<wsse:Password Type="text">${S}</wsse:Password>`, `<wsse:Password Type="text">${M}</wsse:Password>`],
  [`def body = "user=acme&password=${S}&go=1"`, `def body = "user=acme&password=${M}&go=1"`],
  [`curl -d 'client_secret=${S}'`, `curl -d 'client_secret=${M}'`],
  [`setHeader("Authorization", "Basic YWNtZTphY21l")`, `setHeader("Authorization", "Basic ${M}")`],
  [`def auth = "Basic " + "YWNtZTo0NzEx"`, `def auth = "Basic " + "${M}"`],
  [`// Bearer acmeAcmeAcme`, `// Bearer ${M}`],
  [`def t = 'eyJhY21l.eyJhY21l.YWNtZQ'`, `def t = '${M}'`],
  [`new URL("https://acme:${S}@sap.example.test/a")`, `new URL("https://${M}@sap.example.test/a")`],
];

const VISIBLE = [
  `def password = new String(credential.getPassword())`,
  `def password = props.get("password")`,
  `def credential = service.getUserCredential("ACME_PASSWORD")`,
  `password = java.net.URLEncoder.encode(password, "UTF-8")`,
  `def body = "client_id=" + id + "&client_secret=" + secret + "&grant_type=client_credentials"`,
  `def xml = "<auth password='" + password + "' user='" + user + "'/>"`,
  `url << "?user=acme&password=" << password << "&go=1"`,
  `def header = "Digest=\\"" + passwordDigest + "\\", Nonce"`,
  `accessToken = "Bearer " + accessToken`,
  `def token = "\${property.token}"`,
  `def secret = "{{ACME_SECRET}}"`,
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

describe("a secret in code", () => {
  it.each(MASKED)("is masked: %s", (written, shown) => {
    expect(maskCode(written).text).toBe(shown);
    expect(maskCode(`first\n${written}\nlast`).text).toBe(`first\n${shown}\nlast`);
    expect(maskCode(written).places).toBe(shown.split(M).length - 1);
  });

  it("is masked with every line of a private key, and the lines stay", () => {
    const kind = "RSA PRIVATE KEY";
    const key = [keyLine("BEGIN", kind), "acmeacme", "acmeacme", keyLine("END", kind)];
    const masked = maskCode(`a\r\n${key.join("\r\n")}\r\nb`);
    expect(masked).toEqual({ text: `a\r\n${key[0]}${M}\r\n\r\n\r\n${key[3]}\r\nb`, places: 1 });
    expect(maskCode(`${key[0]}\nacme`).text).toBe(`${key[0]}${M}\n`);
    expect(maskCode("-----BEGIN CERTIFICATE-----\nacme").places).toBe(0);
  });

  it("is masked over several lines of one text", () => {
    expect(maskCode(`token = """${S}\n${S}"""\nx`)).toEqual({ text: `token = """${M}\n"""\nx`, places: 1 });
    // One that isn't closed ends with its line.
    expect(maskCode(`token = "${S}\nx = 1`)).toEqual({ text: `token = "${M}\nx = 1`, places: 1 });
  });
});

describe("what isn't a secret", () => {
  it.each(VISIBLE)("stays as it is: %s", (written) => {
    expect(maskCode(written)).toEqual({ text: written, places: 0 });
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
    ),
    fc.constantFrom(keyLine("BEGIN"), keyLine("END"), "eyJ", "https://", "@", "&", S, "=", ":"),
    fc.string({ maxLength: 12 }),
  );

  it("keeps its lines, and is the same when nothing is masked", () =>
    fc.assert(
      fc.property(fc.array(part, { maxLength: 30 }), (parts) => {
        const text = parts.join("");
        const masked = maskCode(text);
        expect(masked.text.split("\n")).toHaveLength(text.split("\n").length);
        if (masked.places === 0) expect(masked.text).toBe(text);
        else expect(masked.text.split(M).length - 1).toBeGreaterThanOrEqual(masked.places);
      }),
      { numRuns: 500 },
    ));

  it.each(["password", 'password="', "<password ", "Basic a", "eyJ", "http://a", keyLine("BEGIN")])(
    "takes time in proportion to its length: %s",
    (repeated) => {
      const time = (length: number) => {
        const text = repeated.repeat(Math.ceil(length / repeated.length));
        const started = performance.now();
        maskCode(text);
        return performance.now() - started;
      };
      time(50_000);
      // Eight times the length. With the square of it, the time would be 64 times as long.
      expect(time(400_000)).toBeLessThan(30 * Math.max(time(50_000), 5));
    },
  );
});
