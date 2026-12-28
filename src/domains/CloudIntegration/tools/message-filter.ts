/**
 * src/domains/CloudIntegration/tools/message-filter.ts
 *
 * The input `messageFilter` (docs/adr/0027): the messages of one interface, for an integration flow that several
 * share. SAP filters them in its own query, by the values that the flow wrote into the message log:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md
 *
 * A number that covers other messages as well would pass for one of this interface. So whatever shows that SAP
 * didn't apply the filter fails the call.
 */

import { z } from "zod";
import { SapApiError } from "../../../core/apiClient.js";
import { ToolInputError, type ErrorCode } from "../../../core/errors.js";
import { odataAnd, odataEq, odataString } from "../../../core/odata.js";
import type { MplRecord } from "./diagnostics-support.js";

const text = () => z.string().min(1).max(512);
/** SAP shows its own option for custom headers with plain values only, and doesn't say how to write a quote in one. */
const plain = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .regex(/^[^']+$/, "SAP doesn't document how to filter by a custom header with an apostrophe");

/**
 * Closed, and never empty: a misspelled name that is dropped, or a filter without a value, would bring the numbers of
 * the whole flow.
 */
export const messageFilterSchema = z
  .strictObject({
    sender: text().optional().describe("Sender in SAP's log (header SAP_Sender)"),
    receiver: text()
      .optional()
      .describe("Receiver in SAP's log (header SAP_Receiver). Several are one text there, separated by commas"),
    applicationMessageType: text()
      .optional()
      .describe("Application message type in SAP's log (header SAP_MessageType)"),
    customHeader: z
      .strictObject({ name: plain(200).describe("Its exact name"), value: plain(512).describe("Its exact value") })
      .optional()
      .describe("A custom header property that the integration flow wrote into the log"),
  })
  .refine((filter) => Object.values(filter).some((value) => value !== undefined), {
    message: "Name at least one of sender, receiver, applicationMessageType and customHeader",
  })
  .optional()
  .describe(
    "Only the messages of one interface, for an integration flow that several share. Compared exactly with SAP's log; if several are given, all must fit",
  );

export type MessageFilter = NonNullable<z.output<typeof messageFilterSchema>>;

/** The names of the filters in a result. */
export const FILTERS = ["sender", "receiver", "application_message_type", "custom_header"] as const;

const PROPERTIES = [
  ["sender", "Sender"],
  ["receiver", "Receiver"],
  ["applicationMessageType", "ApplicationMessageType"],
] as const;

/** Which filters a call has. The values are the caller's words, so they aren't repeated. */
export const filteredBy = (only: MessageFilter): Array<(typeof FILTERS)[number]> =>
  FILTERS.filter((_, index) => [only.sender, only.receiver, only.applicationMessageType, only.customHeader][index]);

/** The part of SAP's `$filter`. */
export const filterClauses = (only: MessageFilter | undefined): string | undefined =>
  odataAnd(...PROPERTIES.map(([name, property]) => only?.[name] !== undefined && odataEq(property, only[name])));

/** SAP's own query option for custom headers. Its definition doesn't list it, its documentation does. */
export const headerOption = (only: MessageFilter | undefined): Record<string, string> =>
  only?.customHeader
    ? {
        filterCustomHeaderProperties: `${odataString(only.customHeader.name)} eq ${odataString(only.customHeader.value)}`,
      }
    : {};

/** The same filter with a value for the custom header that no message has. SAP has nothing for it if it applies it. */
export const matchingNothing = (only: MessageFilter): MessageFilter =>
  only.customHeader
    ? { ...only, customHeader: { ...only.customHeader, value: "(a value that no message has)" } }
    : only;

/** Whether the sender, the receiver and the type of a message are those asked for. */
export const fitsProperties = (record: MplRecord, only: MessageFilter | undefined): boolean =>
  PROPERTIES.every(([name, property]) => only?.[name] === undefined || record[property] === only[name]);

/** Whether one of these custom header properties is the one asked for. */
export const fitsHeader = (
  properties: ReadonlyArray<{ readonly Name?: unknown; readonly Value?: unknown } | null>,
  only: MessageFilter | undefined,
): boolean =>
  !only?.customHeader ||
  properties.some(
    (property) => property?.Name === only.customHeader?.name && property?.Value === only.customHeader?.value,
  );

/** For a tenant that answers as if there were no filter. */
export const notApplied = (what: string) =>
  new ToolInputError(
    `This tenant doesn't apply messageFilter as SAP documents it: ${what}. The result would cover messages of other interfaces as well, so there is none.`,
    "NOT_AVAILABLE",
  );

/** SAP's answer says itself which sender, receiver and type each message has. */
export function assertFits(records: readonly MplRecord[], only: MessageFilter | undefined): void {
  if (records.every((record) => fitsProperties(record, only))) return;
  throw notApplied("it returned a message with another sender, receiver or application message type");
}

/** Errors that a filter can be the reason for. The others, such as a rate limit, speak for themselves. */
const CAN_BE_THE_FILTER: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "UPSTREAM_BAD_REQUEST",
  "UPSTREAM_NOT_FOUND",
  "UPSTREAM_ERROR",
]);

/** Sends a request that has the filter. When SAP refuses it, the error names the filter as a possible reason. */
export async function withFilter<T>(only: MessageFilter | undefined, request: Promise<T>): Promise<T> {
  if (!only) return request;
  try {
    return await request;
  } catch (error) {
    if (!(error instanceof SapApiError) || !CAN_BE_THE_FILTER.has(error.code)) throw error;
    const { status, statusText, url, method, responseBody, isHtmlError, code } = error;
    const message = `SAP refused a request with messageFilter (${filteredBy(only).join(", ")}): ${error.message}`;
    throw new SapApiError({ message, status, statusText, url, method, responseBody, isHtmlError, code, cause: error });
  }
}
