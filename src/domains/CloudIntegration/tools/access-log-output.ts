/**
 * src/domains/CloudIntegration/tools/access-log-output.ts
 *
 * The structured form of sap_cpi_get_inbound_access_log (docs/adr/0016). Whoever calls the tenant decides about parts of
 * a line, so its texts stand only in `untrusted`.
 */

import { z } from "zod";
import {
  listSchema,
  timeSchema,
  toolOutputSchema,
  untrustedSchema,
  untrustedTexts,
  type DataFor,
} from "../../../core/results.js";
import { numeric } from "./diagnostics-output.js";
import type { AccessLogEntry } from "./diagnostics-tenant.js";

const accessLogSchema = listSchema(
  z.object({
    last_modified_at: timeSchema().optional(),
    size_bytes: z.number().optional().describe("Size of the file, on Neo"),
    entries: z
      .number()
      .optional()
      .describe("Number of its entries, which SAP gives on Cloud Foundry in place of the size"),
    at: timeSchema().optional(),
    status: z.int().optional(),
    bytes: z.number().optional().describe("Size of the answer, on Neo"),
    untrusted: untrustedSchema("file_name", "application", "client", "forwarded_for", "user", "method", "path", "raw"),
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
  files: ReadonlyArray<Partial<Record<"fileName" | "application" | "lastModified" | "sizeBytes" | "entries", unknown>>>;
  complete: boolean;
  basis?: { notes: string[] };
}): DataFor<typeof accessLogSchema> {
  return {
    summary: { view: "files", untrusted: {} },
    items: list.files.map((file) => ({
      last_modified_at: file.lastModified as string | undefined,
      size_bytes: numeric(file.sizeBytes),
      entries: numeric(file.entries),
      untrusted: untrustedTexts({ file_name: file.fileName, application: file.application }),
    })),
    truncated: !list.complete,
    total: list.logFiles,
    basis: list.basis,
  };
}

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const LOG_TIME = /^(\d{1,2})\/(\d{1,2}|[A-Z][a-z]{2})\/(\d{4}):(\d{2}:\d{2}:\d{2} [+-]\d{4})$/;

/**
 * `19/Dec/2026:10:00:00 +0000` as ISO 8601; undefined for anything else. Cloud Foundry writes `19/12/2026`. The day came
 * first on a test tenant, but SAP documents no order. So of two possible days it is the one closer to the last change
 * of the file.
 */
function logTime(text: string | undefined, lastModified: string | undefined): string | undefined {
  const [, first = "", second = "", year, time] = LOG_TIME.exec(text ?? "") ?? [];
  const at = (day: string, month: string) => {
    const name = /^\d/.test(month) ? MONTHS[Number(month) - 1] : month;
    return name && /^\d/.test(day) ? Date.parse(`${day} ${name} ${year} ${time}`) : Number.NaN;
  };
  const changed = Date.parse(lastModified ?? "");
  const distance = (ms: number) => (Number.isNaN(changed) ? 0 : Math.abs(ms - changed));
  const [ms] = [at(first, second), at(second, first)]
    .filter((candidate) => !Number.isNaN(candidate))
    .sort((a, b) => distance(a) - distance(b));
  return ms === undefined ? undefined : new Date(ms).toISOString();
}

export function accessLogEntries(log: {
  fileName?: string;
  application?: string;
  lastModified?: string;
  linesInFile?: number;
  matched?: number;
  entries?: readonly AccessLogEntry[];
  basis?: { notes: string[] };
}): DataFor<typeof accessLogSchema> {
  const { matched = 0, entries = [] } = log;
  return {
    summary: {
      view: "entries",
      lines_in_file: log.linesInFile,
      last_modified_at: log.lastModified,
      untrusted: untrustedTexts({ file_name: log.fileName, application: log.application }),
    },
    items: entries.map(({ time, status, bytes, forwardedFor, ...texts }) => ({
      at: logTime(time, log.lastModified),
      status,
      bytes,
      untrusted: untrustedTexts({ ...texts, forwarded_for: forwardedFor }),
    })),
    truncated: matched > entries.length,
    total: matched,
    basis: log.basis,
  };
}
