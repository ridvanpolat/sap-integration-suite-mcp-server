/**
 * src/core/code-secrets.ts
 *
 * Masks secrets that somebody has written into a script, a mapping or a schema (docs/adr/0022, section 5). The rules
 * for error texts (redaction.ts) would make code unreadable, because `password = …` is mostly followed by a call there.
 * So only what stands in the file itself is masked: a text in quotes or between two tags, next to a name that speaks
 * of a secret, and the forms that show what they are, such as a private key. This finds the usual forms, not all.
 *
 * The number of lines stays the same, and every place has the same mark, by which a text that was masked can be told
 * from the original.
 */

import { REDACTED } from "./redaction.js";

/** The word that makes a name one of a secret: `clientSecret`, `API_KEY`, `x-auth-token`. */
const WORD =
  "(?:passw(?:or)?d|passphrase|pwd|secret|token|(?:api|access|account|auth|private|shared|signing|subscription|encryption)[-_]?key)";
/** What ends like this stands next to the secret: the alias of a credential, the address of a token service. */
const NAMES_NO_SECRET =
  /(?:alias|names?|id|ur[li]|path|endpoint|service|type|header|field|param|parameter|property|format|length|size|count|expiry|expires|expiration|expires_?in|lifetime|validity|separator|delimiter|policy|status|store|provider|class|label|text|title|message|description|hint)$/i;
/** A token against forged requests is worth nothing, and to get one a script sends the word `fetch`. */
const CSRF = /csrf|xsrf/i;

/** Shorter ones are separators and signs. */
const MIN_LITERAL = 4;
/** A key in PEM form has a few thousand characters. */
const MAX_KEY = 20_000;

interface Range {
  readonly start: number;
  readonly end: number;
}

/** Whether a value is worth hiding. */
type Test = (value: string) => boolean;

/** The characters of a value that stand in the file, without the parts that are filled in when the code runs. */
const written = (value: string) => value.replace(/\$?\{\{?[^{}]*\}\}?|\$[A-Za-z_][\w.]*/g, "").trim();

/** A word of a language or a protocol, or a blank that the reader fills in, such as `<your key>`. */
const NO_SECRET = /^\s*(?:null|none|undefined|true|false|string|basic|bearer|digest|<[^<>]*>?)\s*$/i;
/** The mark before it closes a text here, and a variable follows: `"password='" + password + "'"`. */
const IS_JOINED = /^\s*["'`]?\s*\+/;

const isLiteral: Test = (value) =>
  written(value).length >= MIN_LITERAL && !NO_SECRET.test(value) && !IS_JOINED.test(value);

/** Something that nobody would write as a word. */
const looksRandom: Test = (value) =>
  /^[^\s"'<>]{8,}$/.test(value) && /[0-9]/.test(value) && /[A-Za-z]/.test(value) && !value.includes("://");

/** What stands after `Basic` or `Bearer`. "Basic Authentication." is no credential. */
const isCredential: Test = (value) => value.length >= 12 && /[0-9+=]|[a-z][A-Z]/.test(value);

/** The whole name that has the word at `at`, with what stands before it. */
function nameBefore(text: string, at: number): string {
  let start = at;
  while (start > 0 && at - start < 60 && /[\w.-]/.test(text[start - 1] ?? "")) start--;
  return text.slice(start, at);
}

const isSecretName = (name: string) => !NAMES_NO_SECRET.test(name) && !CSRF.test(name);

/** Where the text ends that a quotation mark before `from` has opened. One that isn't closed ends with its line. */
function endOfQuote(text: string, from: number, quote: string): number {
  const manyLines = quote.length === 3 || quote === "`";
  // One inside another text ends with that at the latest.
  const outer = quote.startsWith("\\") ? quote.slice(1) : quote;
  for (let at = from; at < text.length; at++) {
    if (text.startsWith(quote, at) || text.startsWith(outer, at)) return at;
    if (text[at] === "\\") at++;
    else if (text[at] === "\n" && !manyLines) return at;
  }
  return text.length;
}

/** Quotation marks, also as they stand inside another text: `"{\"password\":\"…\"}"`. */
const QUOTE = `("""|'''|\\\\?["'\`])`;
/** Goes on with a further part: `"abc" + "def"`. */
const NEXT_PART = new RegExp(`\\s{0,40}\\+\\s{0,40}${QUOTE}`, "y");

/** The text in quotes that starts at `from`, and those that are added to it. */
function* quotedFrom(text: string, from: number, quote: string, isSecret: Test): Iterable<Range> {
  let [start, mark] = [from, quote];
  for (let first = true; ; first = false) {
    const end = endOfQuote(text, start, mark);
    const value = text.slice(start, end);
    if (first && !isSecret(value)) return;
    if (value !== "") yield { start, end };
    NEXT_PART.lastIndex = end + mark.length;
    const next = NEXT_PART.exec(text)?.[1];
    if (next === undefined) return;
    [start, mark] = [NEXT_PART.lastIndex, next];
  }
}

const NAME = `(?<name>${WORD}[\\w-]{0,40})`;
const NAME_END = `(?<closed>\\\\?["'\`])?\\]?\\s{0,20}`;
const VALUE = `\\s{0,20}(?<quote>"""|'''|\\\\?["'\`])`;

/** A text in quotes after what the pattern finds, which ends with the quotation mark. */
function* inQuotes(text: string, pattern: RegExp, isSecret: Test): Iterable<Range> {
  for (const match of text.matchAll(pattern)) {
    const { name = "", closed, quote = "" } = match.groups ?? {};
    const inFront = name && nameBefore(text, match.index + match[0].indexOf(name));
    if (!isSecretName(inFront + name)) continue;
    // In "…&password=" the mark closes the text that the name stands in.
    const before = text[match.index - inFront.length - 1] ?? "";
    if (name && !closed && match[0].endsWith(`=${quote}`) && /[?&"'`]/.test(before)) continue;
    yield* quotedFrom(text, match.index + match[0].length, quote, isSecret);
  }
}

/** The group `value` of a pattern. */
function* inPlace(text: string, pattern: RegExp, isSecret: Test): Iterable<Range> {
  for (const { index, groups: { before = "", value = "", name = "" } = {} } of text.matchAll(pattern)) {
    const start = index + before.length;
    if (isSecretName(name) && isSecret(value)) yield { start, end: start + value.length };
  }
}

const TAG_NAME = `[\\w.:-]{0,60}?(?<name>${WORD}[\\w-]{0,40})`;

const QUOTED: ReadonlyArray<readonly [RegExp, Test]> = [
  // password = "…", "password": "…", [password: "…"]
  [new RegExp(`${NAME}${NAME_END}(?:=>|:=|[=:])${VALUE}`, "gi"), isLiteral],
  // put("password", "…"), and not encode(password, "UTF-8") or {"name": "password", "type": …}
  [
    new RegExp(`${NAME}(?<closed>\\\\?["'\`])\\s{0,20},${VALUE}(?![\\w .-]{1,60}\\\\?["'\`]\\s{0,5}:)`, "gi"),
    isLiteral,
  ],
  // setPassword("…") and .password("…"), and not getPassword("alias")
  [new RegExp(`(?<=\\b(?:set|with)\\w{0,40}|\\.)${NAME}\\s{0,5}\\(${VALUE}`, "gi"), isLiteral],
  // if (apiKey == "…"): only what is no word, because many compare with "null" or "expired"
  [new RegExp(`${NAME}${NAME_END}\\)?\\s{0,5}(?:[=!]==?|\\.equals\\()${VALUE}`, "gi"), looksRandom],
  // <property name="password" value="…"/>, {"name": "password", "value": "…"}, <xsl:param name="password" select="'…'"/>
  [
    new RegExp(
      `${NAME}(?<closed>["'])\\s{0,40},?\\s{0,40}(?:["']?value["']?\\s{0,5}[=:]|select\\s{0,5}=\\s{0,5}["'])${VALUE}`,
      "gi",
    ),
    isLiteral,
  ],
  // "Basic " + "…"
  [new RegExp(`\\b(?:basic|bearer)\\s{0,5}["']\\s{0,20}\\+${VALUE}`, "gi"), looksRandom],
];

const IN_PLACE: ReadonlyArray<readonly [RegExp, Test]> = [
  // <password>…</password>, <wsse:Password Type="…">…</wsse:Password>
  [new RegExp(`(?<before><${TAG_NAME}(?:\\s[^<>]{0,500})?>)(?<value>[^<>]{1,4000})(?=</)`, "gi"), isLiteral],
  // <xsl:variable name="password">…</xsl:variable>
  [
    new RegExp(
      `(?<before><[\\w.:-]{1,80}\\s[^<>]{0,200}?\\bname="${TAG_NAME}"[^<>]{0,200}>)(?<value>[^<>]{1,4000})(?=</)`,
      "gi",
    ),
    isLiteral,
  ],
  // …&client_secret=… inside a text
  [
    new RegExp(
      `(?<before>(?:[?&"'\`\\s;])[\\w.-]{0,40}?(?<name>${WORD})=)(?<value>[^&"'\`\\s;,<>$+{}()[\\]]{1,4000})`,
      "gi",
    ),
    isLiteral,
  ],
  [/(?<before>\b(?:basic|bearer)\s{1,5})(?<value>[A-Za-z0-9+/=._~-]{12,})/gi, isCredential],
  // A JSON web token
  [/(?<![\w-])(?<value>eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?)/g, isLiteral],
  // The user part of an address
  [/(?<before>[a-z][a-z0-9+.-]{0,20}:\/\/)(?<value>[^\s/?#@"'`<>]{1,500})(?=@)/gi, isLiteral],
];

const KEY_START = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = "-----END";

/** A private key, up to its last line. One that has none goes on for as long as a key can be. */
function* privateKeys(text: string): Iterable<Range> {
  let done = 0;
  for (const { index, 0: first } of text.matchAll(KEY_START)) {
    if (index < done) continue;
    const start = index + first.length;
    const rest = text.slice(start, start + MAX_KEY);
    const length = rest.indexOf(KEY_END);
    done = start + (length === -1 ? rest.length : length);
    yield { start, end: done };
  }
}

function* secretsIn(text: string): Iterable<Range> {
  for (const [pattern, isSecret] of QUOTED) yield* inQuotes(text, pattern, isSecret);
  for (const [pattern, isSecret] of IN_PLACE) yield* inPlace(text, pattern, isSecret);
  yield* privateKeys(text);
}

/** Ranges in their order. Those that overlap are one. */
function merged(ranges: Iterable<Range>): Range[] {
  const out: Range[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && range.start <= last.end) out[out.length - 1] = { ...last, end: Math.max(last.end, range.end) };
    else out.push(range);
  }
  return out;
}

export interface MaskedCode {
  readonly text: string;
  /** How many places are masked. With none, `text` is the original. */
  readonly places: number;
}

export function maskCode(text: string): MaskedCode {
  const ranges = merged(secretsIn(text));
  let out = "";
  let at = 0;
  for (const { start, end } of ranges) {
    // Every line of the place stays a line.
    const lines = text.slice(start, end).match(/\r?\n/g) ?? [];
    out += `${text.slice(at, start)}${REDACTED}${lines.join("")}`;
    at = end;
  }
  return { text: out + text.slice(at), places: ranges.length };
}
