/**
 * src/domains/CloudIntegration/tools/diagnostics-tenant.ts
 *
 * Diagnostic tools about the tenant: sap_cpi_check_expiring_security_material and
 * sap_cpi_get_inbound_access_log. Both only read.
 *
 * Key material is never returned. Only HTTP access logs are read (trace logs hold message
 * payloads); their lines are shortened and query strings in them masked.
 */

import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { z } from "zod";
import { defineTool } from "../../../core/tools.js";
import { SapApiError, type BinaryPayload } from "../../../core/apiClient.js";
import { environmentAt } from "../../../core/domains.js";
import { odataEq, odataKey } from "../../../core/odata.js";
import { readCollection, type Collection } from "../../../core/odata-pages.js";
import { truncateText } from "../../../core/redaction.js";
import { TENANT_KEYSTORE } from "../shared.js";
import { accessLogEntries, accessLogFiles, accessLogOutput } from "./access-log-output.js";
import { expiryList, expiryListOutput } from "./diagnostics-output.js";
import { compact, epochMs, isMissing, iso, shorten } from "./diagnostics-support.js";
import { DAY_MS } from "./time-window.js";

const LOG_LINE_CHARS = 500;
const MAX_LOG_FILE_BYTES = 8 * 1024 * 1024;
const MAX_LOG_TEXT_BYTES = 32 * 1024 * 1024;
const MAX_LISTED_FILES = 20;

const gunzipAsync = promisify(gunzip);

// ---------------------------------------------------------------------------
// Access log parsing
// ---------------------------------------------------------------------------

export interface AccessLogEntry {
  time?: string;
  client?: string;
  forwardedFor?: string;
  user?: string;
  method?: string;
  path?: string;
  status?: number;
  bytes?: number;
  raw?: string;
}

/**
 * Common log format, as on Neo. The lines of Cloud Foundry have another address in parentheses, the month as a number,
 * and no size after the status:
 *   10.0.0.1 (203.0.113.7) - - [31/12/2026:23:10:00 +0000] "GET /http/orders HTTP/1.1" 401 …
 * SAP documents neither. The second is what a tenant wrote.
 */
const ACCESS_LINE =
  /^(\S+)(?: \(([^)]*)\))? (\S+) ([^[\]]+) \[([^\]]+)\] "([A-Z]+) (\S+)(?: [^"]*)?" (\d{3})(?: (\S+))?/;

/** Whether a line is about one call. A header that the caller sends can hold what looks like a line of its own. */
const hasOneCall = (line: string) => line.split('] "').length === 2;

/** Parses one line; one in another format is returned shortened as `raw`. */
export function parseAccessLogLine(line: string): AccessLogEntry {
  const match = hasOneCall(line) ? ACCESS_LINE.exec(line) : null;
  if (!match) return { raw: shorten(line, LOG_LINE_CHARS) };
  const [, client, forwardedFor, , user, time, method, target, status, bytes] = match;
  return compact({
    time,
    client,
    forwardedFor: forwardedFor === "-" ? undefined : forwardedFor,
    user: user === "-" ? undefined : user,
    method,
    path: shorten(target ?? "", 300),
    status: Number(status),
    bytes: bytes && /^\d+$/.test(bytes) ? Number(bytes) : undefined,
  });
}

/** SAP writes the type in small letters on Neo and in capitals on Cloud Foundry. */
const isAccessLog = (file: Record<string, unknown>) => String(file["LogFileType"]).toLowerCase() === "http";

/**
 * How long a log file is. On Neo, `Size` is its size. On Cloud Foundry SAP gives the number of its entries there, as the
 * monitor lists it:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/monitoring-system-log-files-4002376.md
 */
function lengthOf(file: Record<string, unknown>, url: string | undefined) {
  const { Size: size, LogFileType: type } = file;
  if (size === undefined || size === null) return {};
  const environment = (url && environmentAt(new URL(url).hostname)) || (type === "HTTP" ? "Cloud Foundry" : "Neo");
  return environment === "Neo" ? { sizeBytes: Number(size) } : { entries: Number(size) };
}

const unreadNote = (count: number) =>
  `${count} ${count > 1 ? "lines have" : "line has"} a format that this tool can't read a status from, so minStatus left ${count > 1 ? "them" : "it"} out. Call the tool without minStatus to see ${count > 1 ? "them" : "it"}.`;

/**
 * What to look at when SAP gives no access log. SAP documents the API for Neo, and the page of the
 * monitor for Cloud Foundry, where it needs a logging service that isn't enabled in every data center:
 * https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/access-logs-c1649cd.md
 */
const WITHOUT_ACCESS_LOG =
  "To find out why an inbound call was refused, look at the page System Log Files in the monitor (section Access Logs; SAP hasn't enabled it in every data center), at the authentication and authorization settings of the endpoint's sender adapter, and at the caller's role (ESBMessaging.send by default).";

async function logFileText(payload: BinaryPayload): Promise<string> {
  const bytes = Buffer.from(payload.base64, "base64");
  const gzip = bytes.length > 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  // The output limit bounds what a small compressed file can expand to.
  const text = gzip ? await gunzipAsync(bytes, { maxOutputLength: MAX_LOG_TEXT_BYTES }) : bytes;
  return text.toString("utf8");
}

export const tenantDiagnosticsTools = [
  defineTool({
    name: "sap_cpi_check_expiring_security_material",
    description:
      "List keystore entries (certificates, key pairs) and certificate-to-user mappings that have expired or expire within a number of days, soonest first. Returns names, owners and dates only; no key material.",
    access: { level: "read" },
    inputSchema: {
      withinDays: z
        .number()
        .int()
        .min(1)
        .max(730)
        .optional()
        .default(30)
        .describe("Report entries that expire within this many days (1-730, defaults to 30)"),
    },
    outputSchema: expiryListOutput,
    identifiers: {},
    handler: async (args, ctx) => {
      const now = Date.now();
      const horizon = now + args.withinDays * DAY_MS;
      const findings: Array<Record<string, unknown> & { daysLeft: number }> = [];
      const assess = (validUntil: number | undefined, describe: () => Record<string, unknown>) => {
        if (validUntil === undefined || validUntil > horizon) return;
        const daysLeft = Math.floor((validUntil - now) / DAY_MS);
        findings.push({
          ...compact(describe()),
          validUntil: iso(validUntil),
          daysLeft,
          state: validUntil <= now ? "expired" : "expiring",
        });
      };

      const keystore = await readCollection<Record<string, unknown>>(ctx.client, "/api/v1/KeystoreEntries", {
        ...TENANT_KEYSTORE,
      });
      for (const entry of keystore.items) {
        assess(epochMs(entry["ValidNotAfter"]), () => ({
          kind: "keystore_entry",
          alias: entry["Alias"],
          type: entry["Type"],
          owner: entry["Owner"],
          keyType: entry["KeyType"],
          subject: typeof entry["SubjectDN"] === "string" ? truncateText(entry["SubjectDN"], 200) : undefined,
        }));
      }

      // SAP offers certificate-to-user mappings on Neo only; their absence is reported, not an error.
      let mappings: Collection<Record<string, unknown>> | undefined;
      try {
        mappings = await readCollection<Record<string, unknown>>(ctx.client, "/api/v1/CertificateUserMappings");
        for (const mapping of mappings.items) {
          assess(epochMs(mapping["ValidUntil"]), () => ({
            kind: "certificate_user_mapping",
            id: mapping["Id"],
            user: mapping["User"],
          }));
        }
      } catch (err) {
        if (!(isMissing(err) || (err instanceof SapApiError && err.status === 403))) throw err;
      }

      findings.sort((a, b) => a.daysLeft - b.daysLeft);
      const result = {
        checkedAt: new Date(now).toISOString(),
        withinDays: args.withinDays,
        summary: {
          keystoreEntries: keystore.items.length,
          certificateUserMappings: mappings?.items.length ?? "not available on this tenant",
          expired: findings.filter((f) => f["state"] === "expired").length,
          expiring: findings.filter((f) => f["state"] === "expiring").length,
        },
        findings,
        // False when SAP has more entries than were read.
        complete: keystore.complete && (mappings?.complete ?? true),
      };
      return ctx.ok(result, { structured: expiryList(result) });
    },
  }),

  defineTool({
    name: "sap_cpi_get_inbound_access_log",
    description:
      "Read the HTTP access log of the runtime node, which records inbound calls including authentication and authorization failures. Without fileName it lists the available log files, newest first; with fileName it returns the last matching lines as short entries (time, client, user, method, path, status). Only HTTP access logs are read, never trace logs.",
    access: { level: "read" },
    inputSchema: {
      fileName: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe("Name of a log file from the list (e.g. http_access_04766fd_2026-12-19.log); omit to list the files"),
      application: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe("Application of the log file, as shown in the list (required with fileName)"),
      minStatus: z
        .number()
        .int()
        .min(100)
        .max(599)
        .optional()
        .describe("Only entries with this HTTP status or higher, e.g. 400 for failed calls"),
      contains: z.string().min(1).max(200).optional().describe("Only lines that contain this text (case-insensitive)"),
      lines: z.number().int().min(1).max(500).optional().default(100).describe("Maximum entries to return (1-500)"),
    },
    outputSchema: accessLogOutput,
    identifiers: { fileName: "targets.file_name", application: "targets.application" },
    handler: async (args, ctx) => {
      const client = ctx.client;

      if (!args.fileName) {
        let page: Collection<Record<string, unknown>>;
        try {
          page = await readCollection<Record<string, unknown>>(client, "/api/v1/LogFiles", {
            $filter: odataEq("LogFileType", "http"),
          });
        } catch (err) {
          if (!isMissing(err)) throw err;
          return ctx.fail("NOT_AVAILABLE", `This tenant offers no log files through SAP's API. ${WITHOUT_ACCESS_LOG}`);
        }
        const files = page.items
          .map((file) => ({ file, modified: epochMs(file["LastModified"]) ?? 0 }))
          .sort((a, b) => b.modified - a.modified)
          .slice(0, MAX_LISTED_FILES)
          .map(({ file, modified }) =>
            compact({
              fileName: file["Name"],
              application: file["Application"],
              lastModified: iso(modified || undefined),
              ...lengthOf(file, ctx.config?.cpi.url),
            }),
          );
        const result = {
          logFiles: page.items.length,
          files,
          complete: page.complete && page.items.length <= MAX_LISTED_FILES,
          ...(files.length === 0 && { basis: { notes: [`SAP lists no HTTP access log. ${WITHOUT_ACCESS_LOG}`] } }),
        };
        return ctx.ok(result, { structured: accessLogFiles(result) });
      }

      if (!args.application) {
        return ctx.fail("INVALID_REQUEST", "application is required with fileName (both are shown in the file list)");
      }
      const key = odataKey({ Name: args.fileName, Application: args.application });
      const meta = (await client.get<Record<string, unknown>>(`/api/v1/LogFiles${key}`)).data ?? {};
      // Trace logs contain message payloads; this tool reads HTTP access logs only.
      if (!isAccessLog(meta)) {
        return ctx.fail(
          "INVALID_REQUEST",
          "Only HTTP access log files (LogFileType 'http') can be read with this tool",
        );
      }

      const download = await client.request<BinaryPayload>({
        method: "GET",
        path: `/api/v1/LogFiles${key}/$value`,
        responseType: "binary",
        maxResponseBytes: MAX_LOG_FILE_BYTES,
      });
      let text: string;
      try {
        text = await logFileText(download.data);
      } catch {
        return ctx.fail("PAYLOAD_TOO_LARGE", "The log file could not be unpacked within the size limit");
      }
      // An archive in another format would show up as lines of garbage.
      if (text.includes("\0")) {
        return ctx.fail(
          "UPSTREAM_INVALID_RESPONSE",
          "SAP sent the log file in a format that this tool can't read. Download it from the page System Log Files in the monitor.",
        );
      }

      const all = text.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const needle = args.contains?.toLowerCase();
      const { minStatus } = args;
      const found = all.filter((line) => !needle || line.toLowerCase().includes(needle)).map(parseAccessLogLine);
      const matched = found.filter(({ status = 0 }) => minStatus === undefined || status >= minStatus);
      const unread = minStatus === undefined ? 0 : found.filter(({ status }) => status === undefined).length;
      const result = compact({
        fileName: args.fileName,
        application: args.application,
        lastModified: iso(epochMs(meta["LastModified"])),
        linesInFile: all.length,
        matched: matched.length,
        // The latest entries, oldest first.
        entries: matched.slice(-args.lines),
        basis: unread > 0 ? { notes: [unreadNote(unread)] } : undefined,
      });
      return ctx.ok(result, { structured: accessLogEntries(result) });
    },
  }),
];
