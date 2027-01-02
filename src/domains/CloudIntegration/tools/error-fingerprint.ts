/**
 * src/domains/CloudIntegration/tools/error-fingerprint.ts
 *
 * `error-fingerprint/v2`: the same value for the same error, whichever message, integration flow or tenant it
 * occurs in. People and programs keep these values to recognise an error, so the rules of v2 don't change. They are
 * in this file and in error-codes.ts, except for what they are applied to: the whole text of an error, not the shortened
 * one that is shown, and three IDs of the message (message-errors.ts). tests/domains/ErrorFingerprint.test.ts pins what
 * they give. Rules that give any text another value are a new format, which comes with a major version of the server
 * (docs/adr/0016). docs/adr/0029 says why v2 follows v1.
 */

import { createHash } from "node:crypto";
import { ERROR_CODE } from "./error-codes.js";

export const ERROR_FINGERPRINT = "error-fingerprint/v2";

const { raw } = String;
/** In front of a date, in English and German, and behind it in Turkish. */
const WEEKDAY = [
  "(?:Mon|Tues?|Wed(?:nes)?|Thu(?:rs)?|Fri|Sat(?:ur)?|Sun)(?:day)?",
  "(?:Mon|Diens|Donners|Frei|Sams|Sonn)tag|Mittwoch|Sonnabend|(?:Mo|Di|Mi|Do|Fr|Sa|So)\\.?",
].join("|");
const TURKISH_WEEKDAY = "Pazartesi|Pzt|Salı?|Çar(?:şamba)?|Per(?:şembe)?|Cum(?:a(?:rtesi)?)?|Cmt|Paz(?:ar)?";
const MONTH =
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
/** German and Turkish ones that differ from the English, and capitals, as Oracle writes them. The day comes first. */
const OTHER_MONTH = [
  "Januar|Jänner|Februar|Febr|Feber|März|Mär|Mrz|Mai|Juni|Juli|Okt(?:ober)?|Dez(?:ember)?",
  "Ocak?|Şub(?:at)?|Mart|N[iİ]s(?:an)?|May[ıI]s|Haz(?:[iİ]ran)?",
  "Tem(?:muz)?|Ağu(?:stos)?|Eyl(?:ül)?|Ek[iİ]m?|Kas(?:[ıI]m)?|Ara(?:l[ıI]k)?",
  "JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC",
].join("|");
/** In front of a word and behind it. `\b` takes the letters that English doesn't have for marks. */
const START = raw`(?<![\w\u00c0-\u024f])`;
const END = raw`(?![\w\u00c0-\u024f])`;
const TH = "(?:st|nd|rd|th)?";
/** In front of a month: `4. `, `4th of `, `04-`, `04/`. */
const DAY = raw`\d{1,2}(?:\.|${TH})[ /-](?:of )?`;
const YEAR = raw`(?:19|20)\d\d`;
/** One that has been taken out already, or 04.01.2027. */
const DATE = raw`(?:#|\d{1,4}([./])\d{1,2}\1\d{1,4}(?!\d))`;

/**
 * A name made of words and numbers. Behind a number comes a word with a capital, such as `0012Order`, or any word behind 2
 * and 4, such as `4HANA` and `2Cash`. At the end stands a number, also with one letter: `V2`, `001B`. Each name can be
 * read in one way only. Otherwise one that isn't a name at its end would take twice as long with every number in it.
 */
const NUMBER_AND_WORD = raw`(?:[24][A-Za-z]+|(?:[0135-9]|\d{2,5})[A-Z][a-z][A-Za-z]*)`;
const LAST_NUMBER = raw`(?:\d+|(?:[0135-9]|\d{2,})[A-Za-z])`;
const PART = raw`(?:(?:[A-Za-z]+|${NUMBER_AND_WORD})${NUMBER_AND_WORD}*${LAST_NUMBER}?|${LAST_NUMBER}|3PL)`;
const NAME = raw`${PART}(?:[_-]+${PART})*(?![\w-])`;
const HEX = raw`[\da-fA-F]`;
/** IDs of a known form: a UUID, an IBAN, and the GUID of a message in SAP, which starts with a time. */
const KNOWN_ID = raw`${HEX}{8}(?:-${HEX}{4}){3}-${HEX}{12}|[A-Z]{2}\d{13,}|A[F-H][\w-]{26}`;
/** What can stand between the name of an ID and the `:`, and behind that: `\"traceId\": \"…`. */
const QUOTES = raw`["'\\ ]{0,3}`;

/** What differs between two occurrences whatever stands around it, in the order in which it is taken out. */
const IDS_AND_TIMES: readonly RegExp[] = [
  // What follows the name of an ID, if it has a digit or is long: `Request ID: ZK3QWJXR`; not: Session ID: expired
  new RegExp(
    raw`(?<=(?:request|correlation|trace|transaction|session)[ _-]?id${QUOTES}[:=>]${QUOTES})\|?(?:(?=[a-z_./+-]{0,14}\d)[\w./+-]{5,}|[\w./+-]{15,})[\w/+-]={0,2}(?::[\dA-F]{8}\b)?`,
    "gi",
  ),
  // Akamai, in front of many cloud systems: `Reference #18.5e3d1702.1735793694.1a2b3c4`
  /#\d+(?:\.[\da-f]+){3}/g,
  // Who answers a mail: a server of Microsoft 365, with the numbers of its diagnosis, or Gmail with an ID. The first has a
  // `^`, because CodeQL takes the name of a host without an anchor for an incomplete check of an address.
  /(?<=^|[^\w.-])(?:[A-Z\d-]+\.){1,2}prod\.(?:outlook|exchangelabs|protection\.outlook)\.com/gi,
  /\b\d+\.\d+:[\dA-F]{8,}\b/g,
  /(?<![\w.-])[\w.-]+(?= - gsmtp)/g,
  // The connection to a broker of Solace
  /(?<=Client name: )[^\s/]+\/\S+/g,
  // A JSON Web Token: `The token eyJhbGci….eyJzdWIi….c2ln… has expired`
  /(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]*/g,
  // In Base64, such as the long IDs of AWS; not a name or a path: oneVeryLongParameter2=on, /ORDERS05/IDOC/E1EDK01/BSART='ZOR'
  new RegExp(
    raw`(?<![\w+/])(?=[A-Z\d+/]*[a-z])(?=[A-Za-z+/]*\d)(?!\/?${PART}(?:\/${PART})*=)[A-Za-z\d+/]{20,}=+(?!\w)`,
    "g",
  ),
  // Long tokens with several digits, such as hashes. Those of Salesforce have 15. `AUTHENTICATION_FAILED_401` is a name.
  new RegExp(raw`(?<![\w-])(?:${KNOWN_ID}|(?=(?:[\w-]*?\d){3})(?!${NAME})(?:[\w-]{16,}|[A-Za-z\d]{15}))(?![\w-])`, "g"),
  // 2026-12-24, also with a time and a zone
  /(?<![\w.-])\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\w-])/g,
  // A time of day, not a part of an address
  /(?<![\w.:])\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?![\d:]|[\da-f]{1,2}:)(?: ?[APap]\.?[Mm]\b\.?)?/g,
  // 4 OCAK 2027, and without the year only if it looks like a month: 4. Januar, 04-JAN-27; not: step 3 may fail
  new RegExp(raw`\b${DAY}(?:${MONTH}|${OTHER_MONTH})${END}\.?[ /-]${YEAR}\b`, "gi"),
  new RegExp(raw`\b${DAY}(?:${MONTH}|${OTHER_MONTH})${END}\.?(?:-\d\d\b)?`, "g"),
  new RegExp(raw`${START}(?:${MONTH}|${OTHER_MONTH})[ -]${YEAR}\b`, "g"),
  new RegExp(raw`\b${MONTH}\.?[ -]\d{1,2}${TH}\b`, "g"),
  new RegExp(raw`${START}(?:${WEEKDAY}|${TURKISH_WEEKDAY}),? (?:den )?${DATE}`, "g"),
  new RegExp(raw`${DATE} (?:${TURKISH_WEEKDAY})${END}`, "g"),
  // Zones, which can change with the season: `12:00:00 CET`, `12:00:00 CEST`
  /(?<=# )(?:CES?T|EES?T|WES?T|MES?Z|GMT|UTC|BST|[ECMP][SD]T)\b/g,
];

/** What differs as well, where it isn't part of a code. */
const VARIABLE = [
  // 0x00007f1a8c0a2b40, and a hexadecimal ID of 8 or more characters. It can begin behind any digit, hence the limit.
  raw`0x[\da-f]+`,
  raw`(?<![a-z])(?=[a-f]*\d)(?=\d*[a-f])[\da-f]{8,64}(?![a-z\d])`,
  // An IPv6 address, also with a port, and a duration such as PT1M30S or 1m30s: days, hours, minutes, seconds
  raw`(?<![\w:.])(?=[a-f:]*\d)(?:(?:[\da-f]+:){8}\d{5}|(?:(?:[\da-f]{0,4}:){3,8}|[\da-f]+::)[\da-f]{0,4})(?<!\w:)(?!\w|:[\w:])`,
  raw`\b(?:P(?:\d+D)?T)?(?:\d+(?:\.\d+)?(?:h|m|m?s)){1,3}\b`,
  // 1st and 2nd, then 1.234567E7, and then 4711, -1.250,00, 1.250,00-, 1'250.00, 10.0.0.1:443 and 10.5 in 10.5MB
  raw`\d+(?:st|nd|rd|th)\b`,
  raw`\d+\.\d+E-?\d+`,
  raw`(?:(?<![^\s"'(\[:=,>])-)?\d+(?:[.:'’]\d+(?:(?![a-z\d])|(?=[kmgt]b\b)))*(?:-(?=$|[\s"')\],;<]))?`,
].join("|");
const CODE_OR_VARIABLE = new RegExp(`(${ERROR_CODE})|${VARIABLE}`, "gi");

/** The address that Java puts behind the name of an object: `InputStream@6d06d69c`, `Loader @4b1210ee`. */
const OBJECT = /@[\da-f]{4,8}(?![\w@-]|\.\w)/g;
/** Several of a kind in a row: `000010, 000020 and 000030`, `['PO-1', 'PO-2']`, `1 234 567,89`, `24 Dec 2026`. */
const ROW =
  /([^\s,;#]{0,80}#[^\s,;]{0,80})(?:(?:[,;] ?(?:(?:and|or|und|oder) )?| (?:and|or|und|oder|sowie|bzw\.|ve|veya|ile|[&/|-]) | )\1(?![^\s,;.:!?)\]}"'\\<>]))+/g;

/** An error can have an answer in it that is escaped for XML: `&lt;code&gt;401`, `&quot;code&quot;:401`, `&#35;18`. */
const MARKS: Readonly<Record<string, string>> = { quot: '"', apos: "'", lt: "<", gt: ">" };
const unescaped = (text: string) =>
  text.replace(
    /&(?:amp;)*(?:(quot|apos|lt|gt)|#(\d{2,3})|#(x[\da-f]{1,2}));/gi,
    (_found, name?: string, decimal?: string, hex?: string) =>
      MARKS[name?.toLowerCase() ?? ""] ?? String.fromCharCode(Number(decimal ?? `0${hex}`)),
  );

/**
 * On one line, without the query of an address. Only behind a number that could be a code the end of a line stays for
 * now: what comes next mostly isn't what the number counts. Texts that are shown have a rule of their own, which may
 * change.
 */
const onOneLine = (text: string) =>
  unescaped(text)
    .replace(/\?[^\s"'<>]*/g, "?…")
    .replace(
      /((?<!\w|\d[.:/-])\d{1,4})?\s+/g,
      (space, number = "") => `${number}${number && /[\n\r]/.test(space) ? "\n" : " "}`,
    )
    .trim();

/**
 * What identifies an error: its whole text, with `#` in place of IDs, times and numbers. A number that is still there is
 * a code. `ids` are those of the message itself, which no rule might recognise.
 */
export function errorPattern(text: string, ids: ReadonlyArray<string | null | undefined> = []): string {
  let pattern = onOneLine(text);
  // Short ones could be part of ordinary words.
  for (const id of ids) if (id && id.length >= 6) pattern = pattern.replaceAll(id, "#");
  for (const part of IDS_AND_TIMES) pattern = pattern.replace(part, "#");
  return pattern
    .replace(OBJECT, "@#")
    .replace(/\bHTTP\/\d(?:\.\d)?/gi, "HTTP/#")
    .replace(CODE_OR_VARIABLE, (_found, code: string | undefined) => code ?? "#")
    .replace(/\n/g, " ")
    .replace(ROW, "$1");
}

export const errorFingerprint = (text: string, ids?: ReadonlyArray<string | null | undefined>): string =>
  createHash("sha256").update(errorPattern(text, ids)).digest("hex").slice(0, 12);
