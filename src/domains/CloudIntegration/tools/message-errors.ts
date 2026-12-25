/**
 * src/domains/CloudIntegration/tools/message-errors.ts
 *
 * Error texts of messages: shortened so that both the failing step and the root cause stay, with
 * query strings masked, and with a fingerprint that tells whether two messages hit the same error.
 */

import { createHash } from "node:crypto";
import type { SapClient } from "../../../core/apiClient.js";
import { odataKey } from "../../../core/odata.js";
import { MPL, TEXT_ACCEPT, isMissing, maskQueries, type MplRecord } from "./diagnostics-support.js";

export interface MessageError {
  /** Shortened text. */
  readonly text: string;
  readonly fingerprint: string;
}

/**
 * The start and the end of an error text. A Java exception chain names its root cause last, so a cut
 * at the end alone would drop the one part that explains the failure.
 */
export function errorExcerpt(text: string, head = 300, tail = 500): string {
  const clean = maskQueries(text);
  const left = clean.length - head - tail;
  return left > 0 ? `${clean.slice(0, head)} … [${left} characters left out] … ${clean.slice(-tail)}` : clean;
}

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

/**
 * Identifies an error across messages, flows and calls: the text without IDs, numbers and times,
 * hashed. Clients store it, so a change of these rules changes what they know an error by.
 */
export function errorFingerprint(text: string, ids: ReadonlyArray<string | null | undefined> = []): string {
  let pattern = maskQueries(text);
  // The IDs of the message itself are known; short ones could be part of ordinary words.
  for (const id of ids) if (id && id.length >= 6) pattern = pattern.replaceAll(id, "#");
  for (const part of VARIABLE_PARTS) pattern = pattern.replace(part, "#");
  return createHash("sha256").update(pattern).digest("hex").slice(0, 12);
}

/** Error text of a message as SAP stores it; undefined when SAP has none. */
export async function errorInformation(client: SapClient, messageGuid: string): Promise<string | undefined> {
  try {
    const path = `${MPL}${odataKey(messageGuid)}/ErrorInformation/$value`;
    const { data } = await client.get<unknown>(path, undefined, TEXT_ACCEPT);
    return typeof data === "string" && data.trim().length > 0 ? data : undefined;
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

export async function messageError(client: SapClient, message: MplRecord): Promise<MessageError | undefined> {
  const { MessageGuid: guid } = message;
  // The type is what SAP declares; what it sent can be anything.
  if (typeof guid !== "string" || !guid) return undefined;
  const text = await errorInformation(client, guid);
  if (text === undefined) return undefined;
  const ids = [guid, message.CorrelationId, message.ApplicationMessageId];
  return { text: errorExcerpt(text), fingerprint: errorFingerprint(text, ids) };
}
