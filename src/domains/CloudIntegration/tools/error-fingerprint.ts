/**
 * src/domains/CloudIntegration/tools/error-fingerprint.ts
 *
 * `error-fingerprint/v1`: the same value for the same error, whichever message, integration flow or tenant it
 * occurs in. People and programs keep these values to recognise an error, so the rules of v1 don't change. They are
 * in this file, except for what they are applied to: the whole text of an error, not the shortened one that is shown,
 * and three IDs of the message (message-errors.ts). tests/domains/ErrorFingerprint.test.ts pins what they give. Rules
 * that give any text another value are a new format, which comes with a major version of the server (docs/adr/0016).
 */

import { createHash } from "node:crypto";

export const ERROR_FINGERPRINT = "error-fingerprint/v1";

const WEEKDAY = "(?:Mon|Tue(?:s)?|Wed(?:nes)?|Thu(?:rs)?|Fri|Sat(?:ur)?|Sun)(?:day)?";
const MONTH =
  "(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)";
/** What differs between two occurrences of one error, in the order in which it is taken out. */
const VARIABLE_PARTS: readonly RegExp[] = [
  // SAP's message GUIDs (28 characters, a time first), and long tokens with several digits: UUIDs, hashes.
  /(?<![\w-])(?:A[F-H][\w-]{26}|(?=(?:[\w-]*?\d){3})[\w-]{16,})(?![\w-])/g,
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g,
  // A time of day, not the end of an address with its port.
  /(?<![\d.:])\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?![\d:])(?: ?[AP]M\b)?/g,
  new RegExp(
    `\\b(?:${WEEKDAY},? )?(?:\\d{1,2}[ -]${MONTH}\\b(?:[ -]\\d{2,4}\\b)?|${MONTH}[ -]\\d{1,2}\\b(?:,? \\d{4}\\b)?)`,
    "g",
  ),
  /\d+(?:[.,:]\d+)*/g,
];

/** On one line, without the query of an address. Texts that are shown have a rule of their own, which may change. */
const onOneLine = (text: string) =>
  text
    .replace(/\?[^\s"'<>]*/g, "?…")
    .replace(/\s+/g, " ")
    .trim();

/**
 * Identifies an error by its whole text without IDs, numbers and times, hashed. `ids` are those of the message
 * itself, which no rule might recognise.
 */
export function errorFingerprint(text: string, ids: ReadonlyArray<string | null | undefined> = []): string {
  let pattern = onOneLine(text);
  // Short ones could be part of ordinary words.
  for (const id of ids) if (id && id.length >= 6) pattern = pattern.replaceAll(id, "#");
  for (const part of VARIABLE_PARTS) pattern = pattern.replace(part, "#");
  return createHash("sha256").update(pattern).digest("hex").slice(0, 12);
}
