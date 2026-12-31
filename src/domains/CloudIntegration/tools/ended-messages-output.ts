/**
 * src/domains/CloudIntegration/tools/ended-messages-output.ts
 *
 * Both forms of a page of sap_cpi_list_ended_messages: the text, and the structured result with its schema
 * (docs/adr/0016). As in the other tools, whatever people can write stands in `untrusted`.
 */

import { z } from "zod";
import {
  cursorListSchema,
  sapCode,
  timeSchema,
  toolOutputSchema,
  untrustedSchema,
  untrustedTexts,
  type DataFor,
} from "../../../core/results.js";
import { compact, epochMs, flowOf, iso } from "./diagnostics-support.js";
import { basisOf, basisSchema, fingerprintFormatSchema, flowName, windowSchema } from "./diagnostics-output.js";
import type { EndedMessage, Span } from "./ended-messages-page.js";
import { ERROR_FINGERPRINT } from "./error-fingerprint.js";
import type { describeBasis } from "./message-basis.js";
import type { MessageError } from "./message-errors.js";
import { describeWindow } from "./time-window.js";

export interface CustomHeader {
  readonly name: string;
  readonly value: string;
}

export interface MessageDetails {
  /** Only if some were named: whether SAP gave the properties of this message, and those with the names. */
  readonly headers?: { readonly read: boolean; readonly found?: readonly CustomHeader[] };
  /** Only for a message with an error: whether SAP was asked for the text, and what it had. */
  readonly error?: { readonly read: boolean; readonly found?: MessageError };
}

const endedListSchema = cursorListSchema(
  z.object({
    message_guid: z.string(),
    status: z.string().optional(),
    started_at: timeSchema().optional(),
    ended_at: timeSchema(),
    error_read: z
      .boolean()
      .optional()
      .describe(
        "Only for a message with an error. False: its text wasn't asked for, or SAP couldn't give it. True without a text: SAP has none",
      ),
    custom_headers_read: z
      .boolean()
      .optional()
      .describe(
        "Only with headerNames. False: SAP couldn't give the custom header properties of this message. True without custom_headers: it has none of these names",
      ),
    fingerprint: z.string().optional().describe("The same for the same error, also in other messages"),
    fingerprint_format: fingerprintFormatSchema.optional(),
    untrusted: untrustedSchema(
      "integration_flow_id",
      "custom_status",
      "application_message_id",
      "application_message_type",
      "correlation_id",
      "sender",
      "receiver",
      "error",
    ).extend({
      predecessor_message_guid: z
        .string()
        .optional()
        .describe(
          "The message whose integration flow called this one, as the call said in its header SAP_MessageProcessingLogId. Left out when SAP has none, for example after an aggregator, or because the calling adapter doesn't send it",
        ),
      custom_headers: z
        .array(z.object({ name: z.string(), value: z.string() }))
        .optional()
        .describe("The properties named in headerNames that the message has. One can be there more than once"),
    }),
  }),
  {
    summary: z.object({
      window: windowSchema.describe("The whole list, the same on each of its pages"),
      covered: z
        .object({ from: timeSchema(), to: timeSchema() })
        .describe(
          "Every message that ended in this span is on this page or on one before it. The next run starts at `to` of the last page",
        ),
    }),
    basis: basisSchema,
  },
);

export const endedListOutput = toolOutputSchema(endedListSchema);

interface Page {
  readonly window: Span;
  readonly covered: Span;
  readonly messages: readonly EndedMessage[];
  readonly details: (message: EndedMessage) => MessageDetails;
  readonly nextCursor: string | undefined;
  readonly basis: ReturnType<typeof describeBasis>;
}

const timesOf = ({ from, to }: Span) => ({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });

/** What both forms say about a message. A custom status that repeats the status is left out, as in the other tools. */
function factsOf({ record, guid, end }: EndedMessage, { headers, error }: MessageDetails) {
  const { Status: status, CustomStatus: customStatus } = record;
  return {
    guid,
    status,
    customStatus: customStatus && customStatus !== status ? customStatus : undefined,
    start: iso(epochMs(record.LogStart)),
    end: new Date(end).toISOString(),
    flow: flowOf(record),
    applicationMessageId: record.ApplicationMessageId,
    applicationMessageType: record.ApplicationMessageType,
    correlationId: record.CorrelationId,
    predecessorMessageGuid: record.PredecessorMessageGuid,
    sender: record.Sender,
    receiver: record.Receiver,
    customHeadersRead: headers?.read,
    headers: headers?.found?.length ? headers.found : undefined,
    errorRead: error?.read,
    error: error?.found?.text,
    fingerprint: error?.found?.fingerprint,
    fingerprintFormat: error?.found && ERROR_FINGERPRINT,
  };
}

/** The page as text and as structured data. */
export function describePage(page: Page): { data: object; structured: DataFor<typeof endedListSchema> } {
  const { nextCursor, basis } = page;
  const facts = page.messages.map((message) => factsOf(message, page.details(message)));
  const window = describeWindow({ from: new Date(page.window.from), to: new Date(page.window.to) });
  const covered = timesOf(page.covered);
  return {
    data: {
      window,
      covered,
      messages: facts.map(({ guid, flow, headers, ...more }) =>
        compact({ messageGuid: guid, integrationFlow: flow, ...more, customHeaders: headers }),
      ),
      complete: nextCursor === undefined,
      nextCursor,
      basis,
    },
    structured: {
      summary: { window, covered },
      items: facts.map((message) => ({
        message_guid: message.guid,
        status: sapCode(message.status),
        started_at: message.start,
        ended_at: message.end,
        error_read: message.errorRead,
        custom_headers_read: message.customHeadersRead,
        fingerprint: message.fingerprint,
        fingerprint_format: message.fingerprint === undefined ? undefined : ERROR_FINGERPRINT,
        untrusted: {
          ...untrustedTexts({
            integration_flow_id: flowName(message.flow),
            custom_status: message.customStatus,
            application_message_id: message.applicationMessageId,
            application_message_type: message.applicationMessageType,
            correlation_id: message.correlationId,
            predecessor_message_guid: message.predecessorMessageGuid,
            sender: message.sender,
            receiver: message.receiver,
            error: message.error,
          }),
          custom_headers: message.headers && [...message.headers],
        },
      })),
      truncated: nextCursor !== undefined,
      next: nextCursor === undefined ? undefined : { cursor: nextCursor },
      basis: basisOf(basis),
    },
  };
}
