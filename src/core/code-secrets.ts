/**
 * src/core/code-secrets.ts
 *
 * Masks secrets that somebody has written into a script, a mapping or a schema (docs/adr/0022, section 5). The rules
 * for error texts (redaction.ts) would make code unreadable, because `password = …` is mostly followed by a call there.
 * So only what stands in the file itself is masked: a text in quotes or between two tags, next to a name that speaks
 * of a secret, and the forms that show what they are, such as a private key. This finds the usual forms, not all.
 *
 * A mark should not hide code, whatever a comment or a quotation mark makes of it. So it stands for something that has
 * the form of a secret, on one line, and never for a part that is filled in when the code runs, such as `${…}`.
 *
 * Every place has the same mark, by which a text that was masked can be told from the original.
 */

import { REDACTED } from "./redaction.js";

/** The word that makes a name one of a secret: `clientSecret`, `API_KEY`, `x-auth-token`. */
const WORD =
  "(?:passwor[dt]|passwd|pass[-_]?phrase|pwd|kennwort|secret|token|(?:api|access|account|auth|private|shared|signing|subscription|encryption)[-_]?key)";
const HAS_WORD = new RegExp(WORD, "i");
/** `dbPass`, `DB_PASS` and `pw1`, and not `bypass` or `passenger`. */
const HAS_SHORT_WORD = /(?:^|[^A-Za-z]|[a-z](?=[A-Z]))(?:pass|Pass|PASS|pw|Pw|PW)\d*$/;
/** For the patterns below. Whether a short word stands alone shows the whole name. */
const ANY_WORD = `(?:${WORD}|pass|pw)`;
/** What ends like this stands next to the secret: the alias of a credential, the address of a token service. */
const NAMES_NO_SECRET =
  /(?:alias|name|id|ur[li]|path|endpoint|service|type|header|field|param|parameter|propert(?:y|ie)|format|length|size|count|expiry|expire|expiration|expires_?in|lifetime|validity|separator|delimiter|polic(?:y|ie)|status|state|store|provider|class|label|text|title|message|description|hint|error|exception|info|request|response|result|body|payload|template|query|prefix|index|pattern|regex|config|list|map|rule|question)s?$/i;
/** A token against forged requests is worth nothing, and `tokenize` cuts a text into pieces. */
const NO_WORD = /csrf|xsrf|tokeni[sz]/i;

const isSecretName = (name: string) =>
  (HAS_WORD.test(name) || HAS_SHORT_WORD.test(name)) && !NAMES_NO_SECRET.test(name) && !NO_WORD.test(name);

/** Shorter ones are separators and signs. */
const MIN_LITERAL = 4;
/** What is longer is a key or a token, and these have few signs. */
const MAX_WITH_SIGNS = 100;
/** A key in PEM form has a few thousand characters. */
const MAX_KEY = 20_000;
/** Lines of a key have 64 characters or more, apart from the last one. */
const MIN_KEY_LINE = 40;

interface Range {
  readonly start: number;
  readonly end: number;
}

// ---------------------------------------------------------------------------
// What has the form of a secret
// ---------------------------------------------------------------------------

/** Whether a value is worth hiding, next to a name. */
type Test = (value: string, name: string) => boolean;

/** Where an expression ends that begins at `from`: with the bracket that closes it, or with the text. */
function endOfExpression(text: string, from: number): number {
  let depth = 0;
  for (let at = from; at < text.length; at++) {
    if (text[at] === "{") depth++;
    else if (text[at] === "}" && --depth === 0) return at + 1;
  }
  return text.length;
}

/** The parts of a value that stand in the file. `${…}` and `{{…}}` are filled in later. */
function writtenParts(value: string): Range[] {
  const parts: Range[] = [];
  let start = 0;
  for (const { index } of value.matchAll(/\$\{|\{\{/g)) {
    if (index < start) continue;
    parts.push({ start, end: index });
    start = endOfExpression(value, index);
  }
  return [...parts, { start, end: value.length }].filter((part) => part.end > part.start);
}

/** The characters of a value that stand in the file. `$name` is filled in as well, but could also belong to a password. */
const written = (value: string) =>
  writtenParts(value)
    .map(({ start, end }) => value.slice(start, end))
    .join("")
    .replace(/\$[A-Za-z_][\w.]*/g, "")
    .trim();

/** A word of a language or a protocol, or a blank that the reader fills in, such as `<your key>` and `****`. */
const NO_SECRET = /^(?:null|none|undefined|true|false|string|basic|bearer|digest|<[^<>]*>?|[x*#.-]+)$/i;
/** The name of a field or a constant next to a word with `key`: `accountKey = "BUKRS"`. */
const IS_NAME = /^[A-Z][A-Z_]*$/;
/** The mark before it closes a text here, and code follows: `"password='" + password + "'"`. */
const IS_JOINED = /^\s*(?:["'`]\s*)?[+,)]/;

/** The characters of keys and tokens: Base64, digits of a hash, parts with a dot or a colon between them. */
const OF_A_KEY = /^[\w+/=.:~%-]+$/;
/** Only a pass phrase has spaces, and then none of the signs that code has. */
const PHRASE = /^[\p{L}\p{N}][\p{L}\p{N} .,!?_-]*$/u;
const NAMES_PHRASE = /pass|pwd|pw|kennwort|secret/i;

/**
 * The end of a comment, a call or a second statement. A quotation mark in a comment or in another text can make code
 * look like a text in quotes, and that has to stay visible.
 */
const IS_CODE = /\/\*|\*\/|[A-Za-z_]\w*\([^()]*\)|;[A-Za-z_][\w.]*=/;

/** One word, or the words of a pass phrase. */
function hasForm(value: string, name: string): boolean {
  if (/\s/.test(value)) return value.length <= MAX_WITH_SIGNS && NAMES_PHRASE.test(name) && PHRASE.test(value);
  return OF_A_KEY.test(value) || (value.length <= MAX_WITH_SIGNS && !IS_CODE.test(value));
}

const isLiteral: Test = (value, name) => {
  const text = written(value);
  if (text.length < MIN_LITERAL || NO_SECRET.test(text) || IS_JOINED.test(value)) return false;
  return hasForm(text, name) && !(/key/i.test(name) && IS_NAME.test(text));
};

/** Something that nobody would write as a word. */
const looksRandom: Test = (value) =>
  value.length >= 8 &&
  /[0-9]/.test(value) &&
  /[A-Za-z]/.test(value) &&
  !value.includes("://") &&
  !/[\s"'<>]/.test(value) &&
  hasForm(written(value), "");

/** `json.access_token`: code that reads it from somewhere. */
const IS_PATH = /^[A-Za-z_$][\w$]*(?:\??\.[A-Za-z_$][\w$]*)+$/;
const isNoPath =
  (isSecret: Test): Test =>
  (value, name) =>
    !IS_PATH.test(value) && isSecret(value, name);

/** What stands after `Basic` or `Bearer`. "Basic Authentication." is no credential. */
const isCredential: Test = (value) => value.length >= 12 && /[0-9+=]|[a-z][A-Z]/.test(value);

/** What stands between two lines of a key when a script puts it together from texts. */
const BETWEEN_KEY_LINES = /^(?:\\[nr]|[\s"'`+\\])*$/;

/** The lines of a key in a part of the text, and nothing that stands between them. */
function* keyLines(text: string, part: Range): Iterable<Range> {
  let last: number | undefined;
  for (const { index, 0: line } of text.slice(part.start, part.end).matchAll(/(?<!\\)[A-Za-z0-9+/]+={0,2}/g)) {
    if (BETWEEN_KEY_LINES.test(line)) continue;
    const [start, end] = [part.start + index, part.start + index + line.length];
    const isLast = () =>
      last !== undefined &&
      BETWEEN_KEY_LINES.test(text.slice(last, start)) &&
      BETWEEN_KEY_LINES.test(text.slice(end, part.end));
    const isLine = line.length >= MIN_KEY_LINE || isLast();
    if (isLine) yield { start, end };
    last = isLine ? end : undefined;
  }
}

/** A part of the text without the white space around it, and without what is filled in later. */
function* writtenIn(text: string, { start, end }: Range): Iterable<Range> {
  const value = text.slice(start, end);
  const first = start + value.length - value.trimStart().length;
  for (const part of writtenParts(value.trim())) yield { start: first + part.start, end: first + part.end };
}

/** What is a secret in a value next to the name of one: all of it, or the lines of a key. */
const secretIn = (text: string, value: Range, isSecret: boolean) =>
  isSecret ? writtenIn(text, value) : keyLines(text, value);

// ---------------------------------------------------------------------------
// Where secrets stand
// ---------------------------------------------------------------------------

/** The whole name that has the word at `at`, with what stands before it. */
function nameBefore(text: string, at: number): string {
  let start = at;
  while (start > 0 && at - start < 60 && /[\w.-]/.test(text[start - 1] ?? "")) start--;
  return text.slice(start, at);
}

/** Where the text ends that a quotation mark before `from` has opened. One that isn't closed ends with its line. */
function endOfQuote(text: string, from: number, quote: string): number {
  const manyLines = quote.length === 3 || quote === "`";
  // One inside another text ends with that at the latest.
  const outer = quote.startsWith("\\") ? quote.slice(1) : quote;
  for (let at = from; at < text.length; at++) {
    if (text.startsWith(quote, at) || text.startsWith(outer, at)) return at;
    if (text[at] === "\\") at++;
    else if (!manyLines && (text[at] === "\n" || text.startsWith("\r\n", at))) return at;
  }
  return text.length;
}

/** Quotation marks, also as they stand inside another text: `"{\"password\":\"…\"}"`. */
const QUOTE = `("""|'''|\\\\?["'\`])`;
/** Goes on with a further part: `"abc" + "def"`. */
const NEXT_PART = new RegExp(`\\s{0,40}\\+\\s{0,40}${QUOTE}`, "y");

interface Quoted {
  readonly from: number;
  readonly quote: string;
  readonly name: string;
  readonly isSecret: Test;
  /** The parts that were added to another text, as far as they have been looked at. */
  readonly seen: Set<string>;
}

/** The text in quotes that starts at `from`, and those that are added to it. */
function* quotedFrom(text: string, { from, quote, name, isSecret, seen }: Quoted): Iterable<Range> {
  let [start, mark] = [from, quote];
  for (let first = true; ; first = false) {
    const end = endOfQuote(text, start, mark);
    const value = text.slice(start, end);
    const isOne = first ? isSecret(value, name) : hasForm(written(value), name);
    yield* secretIn(text, { start, end }, isOne);
    NEXT_PART.lastIndex = end + mark.length;
    const next = isOne ? NEXT_PART.exec(text)?.[1] : undefined;
    if (next === undefined) return;
    [start, mark] = [NEXT_PART.lastIndex, next];
    // A secret in front of this one may have come here already. If both names stand for a pass phrase, or neither does,
    // everything from here on is the same for both. Without this, each secret in a long row of parts would go through the
    // rest of it again.
    const part = `${start} ${NAMES_PHRASE.test(name)}`;
    if (seen.has(part)) return;
    seen.add(part);
  }
}

const NAME = `(?<name>${ANY_WORD}[\\w-]{0,40})`;
const NAME_END = `(?<closed>\\\\?["'\`])?\\]?\\s{0,20}`;
const VALUE = `\\s{0,20}(?<quote>"""|'''|\\\\?["'\`])`;

/** A text in quotes after what the pattern finds, which ends with the quotation mark. */
function* inQuotes(text: string, pattern: RegExp, isSecret: Test): Iterable<Range> {
  const seen = new Set<string>();
  for (const match of text.matchAll(pattern)) {
    const { name: found, closed, quote = "" } = match.groups ?? {};
    const inFront = found ? nameBefore(text, match.index + match[0].indexOf(found)) : "";
    const name = inFront + (found ?? "");
    if (found && !isSecretName(name)) continue;
    // In "…&password=" the mark closes the text that the name stands in.
    const before = text[match.index - inFront.length - 1] ?? "";
    if (found && !closed && match[0].endsWith(`=${quote}`) && /[?&"'`]/.test(before)) continue;
    yield* quotedFrom(text, { from: match.index + match[0].length, quote, name, isSecret, seen });
  }
}

/** The group `value` of a pattern. */
function* inPlace(text: string, pattern: RegExp, isSecret: Test): Iterable<Range> {
  for (const { index, groups: { before = "", value = "", name } = {} } of text.matchAll(pattern)) {
    if (name !== undefined && !isSecretName(name)) continue;
    const start = index + before.length;
    yield* secretIn(text, { start, end: start + value.length }, isSecret(value.trim(), name ?? ""));
  }
}

const TAG_NAME = `(?<name>[\\w.:-]{0,60}?${ANY_WORD}[\\w-]{0,40})`;
/** `name=` without quotation marks around the value. */
const ASSIGNED = `(?<name>[\\w.-]{0,40}?${ANY_WORD})=`;
const BARE_VALUE = `(?<value>[^&"'\`\\s;,<>$+{}()[\\]]{1,4000})`;
/** A call or an operator would follow in code. */
const VALUE_ENDS = `(?=[&"'\`\\s;,<>]|$)`;
/** A quotation mark has opened a text on this line: a word follows on it directly, and no other mark. */
const IN_TEXT = `(?<=["'\`]\\w[^"'\`\\n]{0,400})`;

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
  // new SecretKeySpec("…".getBytes(), "HmacSHA256")
  [new RegExp(`\\bSecretKeySpec\\s{0,5}\\(${VALUE}`, "g"), isLiteral],
];

const IN_PLACE: ReadonlyArray<readonly [RegExp, Test]> = [
  // <password>…</password>, <wsse:Password Type="…">…</wsse:Password>
  [new RegExp(`(?<before><${TAG_NAME}(?:\\s[^<>]{0,500})?>)(?<value>[^<>]{1,4000})(?=</)`, "gi"), isLiteral],
  // <xsl:variable name="password">…</xsl:variable>
  [
    new RegExp(
      `(?<before><[\\w.:-]{1,80}\\s[^<>]{0,200}?\\bname=["']${TAG_NAME}["'][^<>]{0,200}>)(?<value>[^<>]{1,4000})(?=</)`,
      "gi",
    ),
    isLiteral,
  ],
  // …&client_secret=… inside a text
  [new RegExp(`(?<before>[?&"'\`]${ASSIGNED})${BARE_VALUE}`, "gi"), isLiteral],
  // "jdbc:…;user=…;password=…"
  [new RegExp(`(?<before>[\\s;]${ASSIGNED})${IN_TEXT}${BARE_VALUE}${VALUE_ENDS}`, "gi"), isNoPath(isLiteral)],
  // password=… anywhere else, for example in a comment. In code the name of a variable can follow.
  [new RegExp(`(?<before>[\\s;]${ASSIGNED})${BARE_VALUE}${VALUE_ENDS}`, "gi"), isNoPath(looksRandom)],
  // …&sig=…, the signature of an address that opens a storage for whoever has it
  [/(?<before>[?&]sig=)(?<value>[\w%+/=-]{20,500})/gi, isLiteral],
  [/(?<before>\b(?:basic|bearer)\s{1,5})(?<value>[A-Za-z0-9+/=._~-]{12,})/gi, isCredential],
  // "user:…".bytes.encodeBase64()
  [
    /(?<before>["'][^"'\s:$\\]{1,100}:)(?<value>[^"'\s\\]{1,100})(?=["']\.(?:bytes|getBytes\([^()\n]{0,40}\))\.encodeBase64)/g,
    isLiteral,
  ],
  // A JSON web token
  [/(?<![\w-])(?<value>eyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?)/g, isLiteral],
  // The user part of an address
  [/(?<before>[a-z][a-z0-9+.-]{0,20}:\/\/)(?<value>[^\s/?#@"'`<>]{1,500})(?=@)/gi, isLiteral],
];

const KEY_START = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_END = "-----END";

/** The lines of private keys. A key that has no end goes on for as long as one can be. */
function* privateKeys(text: string): Iterable<Range> {
  let done = 0;
  for (const { index, 0: first } of text.matchAll(KEY_START)) {
    if (index < done) continue;
    const start = index + first.length;
    const rest = text.slice(start, start + MAX_KEY);
    const length = rest.indexOf(KEY_END);
    done = start + (length === -1 ? rest.length : length);
    yield* keyLines(text, { start, end: done });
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
  /** How many characters the marks stand for. */
  readonly characters: number;
}

export function maskCode(text: string): MaskedCode {
  const ranges = merged(secretsIn(text));
  let out = "";
  let at = 0;
  let characters = 0;
  for (const { start, end } of ranges) {
    out += text.slice(at, start) + REDACTED;
    characters += end - start;
    at = end;
  }
  return { text: out + text.slice(at), places: ranges.length, characters };
}
