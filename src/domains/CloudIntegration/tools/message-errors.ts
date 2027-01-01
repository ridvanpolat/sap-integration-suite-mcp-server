/**
 * src/domains/CloudIntegration/tools/message-errors.ts
 *
 * Error texts of messages: shortened so that both the failing step and the root cause stay, with
 * query strings masked, and with a fingerprint that tells whether two messages hit the same error.
 */

import { z } from "zod";
import type { SapClient } from "../../../core/apiClient.js";
import { odataKey } from "../../../core/odata.js";
import { MPL, TEXT_ACCEPT, isMissing, maskQueries, type MplRecord } from "./diagnostics-support.js";
import { ERROR_FINGERPRINT, errorFingerprint } from "./error-fingerprint.js";

export interface MessageError {
  /** Shortened text. */
  readonly text: string;
  readonly fingerprint: string;
}

/** What the text form of a result has of an error: all three, or none if no text was read. */
export interface ShownError {
  readonly error?: string;
  readonly fingerprint?: string;
  readonly fingerprintFormat?: typeof ERROR_FINGERPRINT;
}

export const shownError = (error: MessageError | undefined): ShownError =>
  error ? { error: error.text, fingerprint: error.fingerprint, fingerprintFormat: ERROR_FINGERPRINT } : {};

export const fingerprintSchema = z.string().describe("The same for the same error, also in other messages");

export const fingerprintFormatSchema = z
  .literal(ERROR_FINGERPRINT)
  .describe("Fingerprints of one format can be compared. It stays the same within a major version of the server");

/**
 * The start and the end of an error text. A Java exception chain names its root cause last, so a cut
 * at the end alone would drop the one part that explains the failure.
 */
export function errorExcerpt(text: string, head = 300, tail = 500): string {
  const clean = maskQueries(text);
  const left = clean.length - head - tail;
  return left > 0 ? `${clean.slice(0, head)} … [${left} characters left out] … ${clean.slice(-tail)}` : clean;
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
  // The whole text and these IDs are part of error-fingerprint/v1.
  const ids = [guid, message.CorrelationId, message.ApplicationMessageId];
  return { text: errorExcerpt(text), fingerprint: errorFingerprint(text, ids) };
}
