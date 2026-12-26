/**
 * src/core/logger.ts
 *
 * Structured logging (docs/adr/0006-observability.md): one JSON object per
 * line on stderr — stdout is reserved for MCP frames on STDIO. Schema:
 *   timestamp, level, event, message?, toolName?, domain?, sessionId?,
 *   requestId?, durationMs?, outcome?, errorCode?, plus event fields.
 * Values of credential-like keys are masked and bearer/basic credentials are
 * scrubbed from strings before serialization. Payloads are never logged at
 * info or above by the callers. A line has a limit, because callers choose the
 * IDs in it.
 */

import { isSensitiveKey, REDACTED, truncateText } from "./redaction.js";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
  /** Logger that adds `bindings` to every record. */
  child(bindings: LogFields): Logger;
  isEnabled(level: LogLevel): boolean;
}

export type LogRecord = Readonly<Record<string, unknown>> & { readonly level: LogLevel; readonly event: string };

export interface LoggerOptions {
  readonly level: LogLevel;
  /** Receives each serialized line (default: process.stderr). */
  readonly sink?: (line: string) => void;
  readonly bindings?: LogFields;
  /** Secondary sink (e.g. MCP notifications/message); failures are ignored. */
  readonly forward?: (record: LogRecord) => void;
  readonly now?: () => Date;
}

const SEVERITY: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const CREDENTIAL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [REDACTED]"],
  [/\bUser\s+[^,\s]{8,},\s*Organization\s+[^,\s]{8,}/g, "User [REDACTED], Organization [REDACTED]"],
  [/\b(JSESSIONID|__VCAP_ID__|SAP_SESSIONID_[A-Z0-9_]+)=[^;\s"]+/g, "$1=[REDACTED]"],
];

function scrubString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) out = out.replace(pattern, replacement);
  return out;
}

/** Masks credential-like keys and scrubs credential patterns, at any depth. */
export function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[depth limit]";
  if (typeof value === "string") return scrubString(value);
  if (value instanceof Error) return { name: value.name, message: scrubString(value.message) };
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => sanitizeLogValue(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] =
        isSensitiveKey(key) && child !== undefined && child !== null && child !== ""
          ? REDACTED
          : sanitizeLogValue(child, depth + 1);
    }
    return out;
  }
  return value;
}

/** Container runtimes split a longer line (docs/adr/0017, section 6), and then it is no JSON any more. */
const MAX_LINE_BYTES = 16_000;

interface Limit {
  /** Characters of a text. */
  readonly text: number;
  /** Entries of a list, and fields of an object inside the record. */
  readonly entries: number;
}

/** How much of its values a line keeps if it is too long: less and less, until it fits. */
const LIMITS: readonly Limit[] = [
  { text: 4_000, entries: 50 },
  { text: 500, entries: 50 },
  { text: 100, entries: 10 },
  { text: 30, entries: 3 },
];
/** At least this much stays of a text that is a field of the record, such as who approved a change. */
const FIELD_TEXT = 200;

function shortened(value: unknown, limit: Limit): unknown {
  if (typeof value === "string") return truncateText(value, limit.text);
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, limit.entries).map((entry) => shortened(entry, limit));
  const fields = Object.entries(value).slice(0, limit.entries);
  return Object.fromEntries(fields.map(([name, field]) => [shortened(name, limit), shortened(field, limit)]));
}

/** The record as JSON. All of its fields stay, whatever a caller put into one, and `shortened` says that some are cut. */
function lineOf(record: LogRecord): string {
  let line = JSON.stringify(record);
  for (const limit of LIMITS) {
    if (Buffer.byteLength(line) <= MAX_LINE_BYTES) break;
    const ofText = { ...limit, text: Math.max(limit.text, FIELD_TEXT) };
    const fields = Object.entries(record).map(([name, value]) => [
      name,
      shortened(value, typeof value === "string" ? ofText : limit),
    ]);
    line = JSON.stringify({ ...Object.fromEntries(fields), shortened: true });
  }
  return line;
}

export function parseLogLevel(value: string | undefined, fallback: LogLevel = "info"): LogLevel {
  return value === "debug" || value === "info" || value === "warn" || value === "error" ? value : fallback;
}

export function createLogger(options: LoggerOptions): Logger {
  const sink = options.sink ?? ((line: string) => process.stderr.write(`${line}\n`));
  const now = options.now ?? (() => new Date());
  const threshold = SEVERITY[options.level];
  const bindings = options.bindings ?? {};

  const emit = (level: LogLevel, event: string, fields: LogFields = {}) => {
    if (SEVERITY[level] < threshold) return;
    const record = sanitizeLogValue({ ...bindings, ...fields }) as Record<string, unknown>;
    const ordered: LogRecord = { timestamp: now().toISOString(), level, event, ...record };
    let line: string;
    try {
      line = lineOf(ordered);
    } catch {
      line = JSON.stringify({ timestamp: ordered["timestamp"], level, event, message: "[unserializable log record]" });
    }
    try {
      sink(line);
    } catch {
      // Logging must never fail the caller.
    }
    if (options.forward) {
      try {
        options.forward(ordered);
      } catch {
        // The secondary sink is best effort; the record is already on stderr.
      }
    }
  };

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
    child: (extra) => createLogger({ ...options, bindings: { ...bindings, ...extra } }),
    isEnabled: (level) => SEVERITY[level] >= threshold,
  };
}

/** Adapter for components that log `(level, message)` strings (e.g. the SAP client). */
export function legacyLogFunction(logger: Logger, event: string): (level: LogLevel, message: string) => void {
  return (level, message) => logger[level](event, { message });
}

/**
 * Sink for the MCP SDK's own diagnostics. The SDK writes them to `console` by default, and
 * `console.debug` goes to stdout, which carries only MCP frames on the STDIO transport.
 */
export function sdkDiagnostics(logger: Logger): { debug(...args: unknown[]): void; warn(...args: unknown[]): void } {
  const text = (args: unknown[]): string =>
    args
      .map((arg) => (arg instanceof Error ? arg.message : typeof arg === "string" ? arg : JSON.stringify(arg)))
      .join(" ");
  return {
    debug: (...args) => logger.debug("sdk.diagnostic", { message: text(args) }),
    warn: (...args) => logger.warn("sdk.diagnostic", { message: text(args) }),
  };
}
