/**
 * src/domains/CloudIntegration/tools/diagnostics-output.ts
 *
 * The structured form of the diagnostic tools (docs/adr/0016): the schemas they declare, and how a
 * result is brought into them. The text keeps the names it has had since 3.0; both hold the same facts.
 *
 * People choose the names and IDs in a tenant, so these stand in `untrusted` like error texts do.
 * SAP's answers can hold any type, so every value is checked or converted on the way.
 */

import { z } from "zod";
import {
  itemSchema,
  listSchema,
  sapCode,
  sapGuid,
  timeSchema,
  toolOutputSchema,
  untrustedSchema,
  untrustedTexts,
  type DataFor,
} from "../../../core/results.js";
import { MPL_ERROR_STATUSES, UNKNOWN_FLOW } from "./diagnostics-support.js";
import type { AccessLogEntry } from "./diagnostics-tenant.js";
import { ERROR_FINGERPRINT } from "./error-fingerprint.js";
import { FILTERS } from "./message-filter.js";
import type { describeBasis } from "./message-basis.js";
import type { FoundMessage } from "./related-messages.js";
import type { describeWindow } from "./time-window.js";

export const windowSchema = z.object({ from: timeSchema().optional(), to: timeSchema(), hours: z.number().optional() });

const BASIS = "What the result rests on, and what SAP's log can't show";
export const basisSchema = z
  .object({
    log_levels: z.array(z.string()).optional(),
    external_logging: z.enum(["active", "inactive", "not_available", "unknown"]).optional(),
    notes: z.array(z.string()).optional(),
  })
  .describe(BASIS);

/** The basis of the tools that have `messageFilter`. */
const filteredBasisSchema = basisSchema
  .extend({
    filtered_by: z
      .array(z.enum(FILTERS))
      .optional()
      .describe(
        "The parts of messageFilter that every number and message here is limited to. Left out without a filter",
      ),
  })
  .describe(BASIS);

export const fingerprintFormatSchema = z
  .literal(ERROR_FINGERPRINT)
  .describe("Fingerprints of one format can be compared. It stays the same within a major version of the server");

const rateSchema = z.number().nullable().describe("Null when SAP's log can't carry a rate; basis.notes says why");

export const basisOf = (basis: Partial<ReturnType<typeof describeBasis>>) => ({
  log_levels: basis.logLevels?.flatMap((level) => sapCode(level) ?? []),
  external_logging: basis.externalLogging,
  notes: basis.notes,
  ...(basis.filteredBy && { filtered_by: basis.filteredBy }),
});

/** SAP names no flow for some messages; the text then says "(unknown)". */
export const flowName = (flow: unknown) => (flow === UNKNOWN_FLOW ? undefined : flow);
const numeric = (value: unknown) => (Number.isFinite(value) ? (value as number) : undefined);

// ---------------------------------------------------------------------------
// sap_cpi_find_messages_by_business_key
// ---------------------------------------------------------------------------

const messageSchema = z.object({
  message_guid: z.string().optional(),
  status: z.string().optional(),
  started_at: timeSchema().optional(),
  ended_at: timeSchema().optional(),
  duration_ms: z.number().optional(),
  untrusted: untrustedSchema(
    "integration_flow_id",
    "custom_status",
    "application_message_id",
    "application_message_type",
    "correlation_id",
    "sender",
    "receiver",
    "error",
  ),
});

const messageListSchema = listSchema(
  messageSchema.extend({
    related: z
      .array(messageSchema)
      .optional()
      .describe(
        "With includeRelated: other messages with the same correlation ID, the earliest first. Listed once, with the first message found of that ID",
      ),
  }),
  {
    summary: z.object({
      searched_in: z.enum(["application_message_id", "correlation_id", "message_guid", "custom_header"]),
      hits_read: z.int().optional().describe("Custom header properties that were read"),
    }),
    basis: filteredBasisSchema,
  },
);

export const messageListOutput = toolOutputSchema(messageListSchema);

const messageRow = (message: FoundMessage) => ({
  message_guid: sapGuid(message.messageGuid),
  status: sapCode(message.status),
  started_at: message.start,
  ended_at: message.end,
  duration_ms: numeric(message.durationMs),
  untrusted: untrustedTexts({
    integration_flow_id: flowName(message.integrationFlow),
    custom_status: message.customStatus,
    application_message_id: message.applicationMessageId,
    application_message_type: message.applicationMessageType,
    correlation_id: message.correlationId,
    sender: message.sender,
    receiver: message.receiver,
    error: message.error,
  }),
});

export function messageList(found: {
  searchedIn: z.input<typeof messageListSchema>["summary"]["searched_in"];
  found: number;
  messages: readonly FoundMessage[];
  hitsRead?: number;
  /** False when the number found is a lower limit. */
  counted: boolean;
  complete: boolean;
  basis: ReturnType<typeof describeBasis>;
}): DataFor<typeof messageListSchema> {
  return {
    summary: { searched_in: found.searchedIn, hits_read: found.hitsRead },
    items: found.messages.map((message) => ({ ...messageRow(message), related: message.related?.map(messageRow) })),
    truncated: !found.complete,
    total: found.counted ? found.found : undefined,
    basis: basisOf(found.basis),
  };
}

// ---------------------------------------------------------------------------
// sap_cpi_summarize_failures
// ---------------------------------------------------------------------------

const failureListSchema = listSchema(
  z.object({
    failed: z.int(),
    escalated: z.int(),
    retry: z.int(),
    first_failure_at: timeSchema().optional(),
    last_failure_at: timeSchema().optional(),
    last_message_guid: z.string().optional(),
    errors: z
      .array(
        z.object({
          fingerprint: z.string().describe("The same for the same error, also in other messages"),
          fingerprint_format: fingerprintFormatSchema,
          status: z.string().optional(),
          message_guid: z.string().optional(),
          at: timeSchema().optional(),
          messages: z.int(),
          untrusted: untrustedSchema("error"),
        }),
      )
      .describe("The distinct errors of the latest messages; the latest failed message comes first"),
    untrusted: untrustedSchema("integration_flow_id", "name", "package_id"),
  }),
  {
    summary: z.object({
      window: windowSchema,
      failed: z.int(),
      escalated: z.int(),
      retry: z.int(),
      all_messages: z.int(),
      failure_rate: rateSchema,
      analysed: z.int().describe("Failed messages behind the numbers per integration flow"),
      complete: z.boolean().describe("False when SAP has more messages with errors than were analysed"),
      integration_flows_with_failures: z.int(),
      integration_flows_affected: z.int(),
    }),
    basis: filteredBasisSchema,
  },
);

export const failureListOutput = toolOutputSchema(failureListSchema);

interface FlowReport {
  integrationFlow?: string;
  name?: string;
  packageId?: string;
  failed?: number;
  escalated?: number;
  retry?: number;
  firstFailure?: string;
  lastFailure?: string;
  lastMessageGuid?: string | null;
  errors?: ReadonlyArray<{
    fingerprint?: string;
    status?: string | null;
    messageGuid?: string | null;
    at?: string;
    messages?: number;
    error?: string;
  }>;
}

export function failureList(report: {
  window: ReturnType<typeof describeWindow>;
  failed: number;
  escalated: number;
  retry: number;
  allMessages: number;
  failureRate: number | null;
  analysed: number;
  complete: boolean;
  integrationFlowsWithFailures: number;
  integrationFlowsAffected: number;
  byIntegrationFlow: readonly FlowReport[];
  basis: ReturnType<typeof describeBasis>;
}): DataFor<typeof failureListSchema> {
  return {
    summary: {
      window: report.window,
      failed: report.failed,
      escalated: report.escalated,
      retry: report.retry,
      all_messages: report.allMessages,
      failure_rate: report.failureRate,
      analysed: report.analysed,
      complete: report.complete,
      integration_flows_with_failures: report.integrationFlowsWithFailures,
      integration_flows_affected: report.integrationFlowsAffected,
    },
    items: report.byIntegrationFlow.map((flow) => ({
      failed: flow.failed ?? 0,
      escalated: flow.escalated ?? 0,
      retry: flow.retry ?? 0,
      first_failure_at: flow.firstFailure,
      last_failure_at: flow.lastFailure,
      last_message_guid: sapGuid(flow.lastMessageGuid),
      errors: (flow.errors ?? []).map((error) => ({
        fingerprint: error.fingerprint ?? "",
        fingerprint_format: ERROR_FINGERPRINT,
        status: sapCode(error.status),
        message_guid: sapGuid(error.messageGuid),
        at: error.at,
        messages: error.messages ?? 1,
        untrusted: untrustedTexts({ error: error.error }),
      })),
      untrusted: untrustedTexts({
        integration_flow_id: flowName(flow.integrationFlow),
        name: flow.name,
        package_id: flow.packageId,
      }),
    })),
    truncated: report.byIntegrationFlow.length < report.integrationFlowsAffected,
    total: report.integrationFlowsAffected,
    basis: basisOf(report.basis),
  };
}

// ---------------------------------------------------------------------------
// sap_cpi_get_process_health
// ---------------------------------------------------------------------------

const healthSchema = itemSchema(
  z.object({
    verdict: z.enum(["healthy", "degraded", "failing", "no_messages", "not_deployed"]),
    deployment: z.object({
      status: z.string().optional().describe("SAP's status, or NOT_DEPLOYED"),
      type: z.string().optional(),
      deployed_at: timeSchema().optional(),
      untrusted: untrustedSchema("version", "deployed_by", "error"),
    }),
    window: windowSchema,
    messages: z.object({
      completed: z.int(),
      failed: z.int(),
      retry: z.int(),
      escalated: z.int(),
      processing: z.int(),
      // https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/message-status-733a57b.md
      other: z.int().optional().describe("Messages in any other status. The next three are part of it"),
      cancelled: z.int().optional().describe("Removed from a JMS queue by hand"),
      discarded: z.int().optional().describe("Started by a timer that ran on another worker node: normal, SAP says"),
      abandoned: z.int().optional().describe("Interrupted, or silent for long. SAP may still resume them"),
      total: z.int(),
    }),
    failure_rate: rateSchema,
    last_failure: z
      .object({
        message_guid: z.string().optional(),
        status: z.string().optional(),
        at: timeSchema().optional(),
        fingerprint: z.string().optional(),
        fingerprint_format: fingerprintFormatSchema.optional(),
        untrusted: untrustedSchema("application_message_id", "error"),
      })
      .optional()
      .describe("The latest message in the most serious status"),
    newest_error: z
      .object({
        message_guid: z.string().optional(),
        status: z.enum(MPL_ERROR_STATUSES),
        at: timeSchema().optional().describe("When it ended, or started if SAP's log has no end for it"),
        completed_since: z
          .int()
          .nullable()
          .optional()
          .describe(
            "Messages of the window that completed after that, as far as SAP's log holds them. Null when it keeps failures only; basis.notes says why",
          ),
      })
      .optional()
      .describe("The newest message with an error, whichever of FAILED, ESCALATED and RETRY it has"),
    last_completed_at: timeSchema()
      .optional()
      .describe(
        "When the newest completed message of the window ended. Left out when an error came later and SAP's log keeps failures only",
      ),
    errors_since_last_completed: z
      .int()
      .nullable()
      .optional()
      .describe(
        "Messages with an error that ended after the last completed one, or all of the window if none has completed. Left out if no message has an error. Null when SAP's log keeps failures only; basis.notes says why",
      ),
    oldest_processing: z
      .object({ message_guid: z.string().optional(), started_at: timeSchema() })
      .optional()
      .describe(
        "The message in process that started first. One that started before the window isn't seen, so a longer window can show an older one. A flow that aggregates messages can keep one in process for days, SAP says",
      ),
    untrusted: untrustedSchema("integration_flow_id"),
  }),
  { basis: filteredBasisSchema },
);

export const healthOutput = toolOutputSchema(healthSchema);

type Health = z.input<typeof healthSchema>["item"];

export function health(report: {
  integrationFlow: string;
  verdict: Health["verdict"];
  deployment: Partial<Record<"status" | "version" | "type" | "deployedBy" | "deployedOn" | "error", unknown>>;
  window: ReturnType<typeof describeWindow>;
  messages: Health["messages"];
  failureRate: number | null;
  lastFailure?: Partial<
    Record<"messageGuid" | "status" | "applicationMessageId", string | null> &
      Record<"at" | "error" | "fingerprint", string>
  >;
  newestError?: {
    messageGuid?: string;
    status: (typeof MPL_ERROR_STATUSES)[number];
    at?: string;
    completedSince?: number | null;
  };
  lastCompleted?: string;
  errorsSinceLastCompleted?: number | null;
  oldestProcessing?: { messageGuid?: string; startedAt: string };
  basis: ReturnType<typeof describeBasis>;
}): DataFor<typeof healthSchema> {
  const { deployment, lastFailure, newestError, oldestProcessing } = report;
  return {
    item: {
      verdict: report.verdict,
      deployment: {
        status: sapCode(deployment.status),
        type: sapCode(deployment.type),
        deployed_at: deployment.deployedOn as string | undefined,
        untrusted: untrustedTexts({
          version: deployment.version,
          deployed_by: deployment.deployedBy,
          error: deployment.error,
        }),
      },
      window: report.window,
      messages: report.messages,
      failure_rate: report.failureRate,
      last_failure: lastFailure && {
        message_guid: sapGuid(lastFailure.messageGuid),
        status: sapCode(lastFailure.status),
        at: lastFailure.at,
        fingerprint: lastFailure.fingerprint,
        fingerprint_format: lastFailure.fingerprint ? ERROR_FINGERPRINT : undefined,
        untrusted: untrustedTexts({
          application_message_id: lastFailure.applicationMessageId,
          error: lastFailure.error,
        }),
      },
      newest_error: newestError && {
        message_guid: sapGuid(newestError.messageGuid),
        status: newestError.status,
        at: newestError.at,
        completed_since: newestError.completedSince,
      },
      last_completed_at: report.lastCompleted,
      errors_since_last_completed: report.errorsSinceLastCompleted,
      oldest_processing: oldestProcessing && {
        message_guid: sapGuid(oldestProcessing.messageGuid),
        started_at: oldestProcessing.startedAt,
      },
      untrusted: untrustedTexts({ integration_flow_id: report.integrationFlow }),
    },
    basis: basisOf(report.basis),
  };
}

// ---------------------------------------------------------------------------
// sap_cpi_check_expiring_security_material
// ---------------------------------------------------------------------------

const expiryListSchema = listSchema(
  z.object({
    kind: z.enum(["keystore_entry", "certificate_user_mapping"]),
    state: z.enum(["expired", "expiring"]),
    valid_until: timeSchema(),
    days_left: z.int(),
    untrusted: untrustedSchema("alias", "type", "owner", "key_type", "subject", "id", "user"),
  }),
  {
    summary: z.object({
      checked_at: timeSchema(),
      within_days: z.int(),
      keystore_entries: z.int(),
      certificate_user_mappings: z.int().nullable().describe("Null when the tenant doesn't offer them"),
      expired: z.int(),
      expiring: z.int(),
    }),
  },
);

export const expiryListOutput = toolOutputSchema(expiryListSchema);

type Expiry = z.input<typeof expiryListSchema>["items"][number];

export function expiryList(report: {
  checkedAt: string;
  withinDays: number;
  summary: { keystoreEntries: number; certificateUserMappings: number | string; expired: number; expiring: number };
  findings: ReadonlyArray<Readonly<Record<string, unknown>>>;
  complete: boolean;
}): DataFor<typeof expiryListSchema> {
  const { summary } = report;
  return {
    summary: {
      checked_at: report.checkedAt,
      within_days: report.withinDays,
      keystore_entries: summary.keystoreEntries,
      certificate_user_mappings:
        typeof summary.certificateUserMappings === "number" ? summary.certificateUserMappings : null,
      expired: summary.expired,
      expiring: summary.expiring,
    },
    items: report.findings.map((finding) => ({
      // Set by the tool itself, not by SAP.
      kind: finding["kind"] as Expiry["kind"],
      state: finding["state"] as Expiry["state"],
      valid_until: finding["validUntil"] as string,
      days_left: finding["daysLeft"] as number,
      untrusted: untrustedTexts({
        alias: finding["alias"],
        type: finding["type"],
        owner: finding["owner"],
        key_type: finding["keyType"],
        subject: finding["subject"],
        id: finding["id"],
        user: finding["user"],
      }),
    })),
    truncated: !report.complete,
    total: report.complete ? report.findings.length : undefined,
  };
}

// ---------------------------------------------------------------------------
// sap_cpi_get_inbound_access_log
// ---------------------------------------------------------------------------

const accessLogSchema = listSchema(
  z.object({
    last_modified_at: timeSchema().optional(),
    size_bytes: z.number().optional(),
    at: timeSchema().optional(),
    status: z.int().optional(),
    bytes: z.number().optional(),
    untrusted: untrustedSchema("file_name", "application", "client", "user", "method", "path", "raw"),
  }),
  {
    summary: z.object({
      view: z.enum(["files", "entries"]).describe("What `items` holds: log files, or entries of one file"),
      lines_in_file: z.int().optional(),
      last_modified_at: timeSchema().optional(),
      untrusted: untrustedSchema("file_name", "application"),
    }),
    basis: z.object({ notes: z.array(z.string()) }).optional(),
  },
);

export const accessLogOutput = toolOutputSchema(accessLogSchema);

export function accessLogFiles(list: {
  logFiles: number;
  files: ReadonlyArray<Partial<Record<"fileName" | "application" | "lastModified" | "sizeBytes", unknown>>>;
  complete: boolean;
  basis?: { notes: string[] };
}): DataFor<typeof accessLogSchema> {
  return {
    summary: { view: "files", untrusted: {} },
    items: list.files.map((file) => ({
      last_modified_at: file.lastModified as string | undefined,
      size_bytes: numeric(file.sizeBytes),
      untrusted: untrustedTexts({ file_name: file.fileName, application: file.application }),
    })),
    truncated: !list.complete,
    total: list.logFiles,
    basis: list.basis,
  };
}

/** `19/Dec/2026:10:00:00 +0000` as ISO 8601; undefined for anything else. */
function logTime(text: string | undefined): string | undefined {
  const match = /^(\d{1,2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}:\d{2}:\d{2} [+-]\d{4})$/.exec(text ?? "");
  const ms = match ? Date.parse(match.slice(1).join(" ")) : Number.NaN;
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

export function accessLogEntries(log: {
  fileName?: string;
  application?: string;
  lastModified?: string;
  linesInFile?: number;
  matched?: number;
  entries?: readonly AccessLogEntry[];
}): DataFor<typeof accessLogSchema> {
  const { matched = 0, entries = [] } = log;
  return {
    summary: {
      view: "entries",
      lines_in_file: log.linesInFile,
      last_modified_at: log.lastModified,
      untrusted: untrustedTexts({ file_name: log.fileName, application: log.application }),
    },
    items: entries.map(({ time, status, bytes, ...texts }) => ({
      at: logTime(time),
      status,
      bytes,
      untrusted: untrustedTexts(texts),
    })),
    truncated: matched > entries.length,
    total: matched,
  };
}
