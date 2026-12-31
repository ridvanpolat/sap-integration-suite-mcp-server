/**
 * src/domains/CloudIntegration/tools/message-basis.ts
 *
 * What a statement about messages rests on. SAP's log doesn't always hold every message: the log
 * level decides which ones it keeps, and External Logging stores them in another system.
 *
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/setting-log-levels-4e6d3fc.md
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/external-logging-ad719c1.md
 */

import type { EnvConfig } from "../../../config/env.js";
import { SapApiError } from "../../../core/apiClient.js";
import { environmentAt } from "../../../core/domains.js";
import { odataKey } from "../../../core/odata.js";
import type { ToolContext } from "../../../core/tools.js";
import { compact, isMissing, type MplRecord } from "./diagnostics-support.js";
import { filteredBy, type MessageFilter } from "./message-filter.js";
import { DAY_MS, type TimeWindow } from "./time-window.js";

/**
 * `not_available`: the tenant has no such feature. `unknown`: SAP didn't say, for example for lack of a role, or
 * because the server calls it by a host that isn't the tenant's own.
 */
export type ExternalLoggingState = "active" | "inactive" | "not_available" | "unknown";

const STATE_TTL_MS = 10 * 60_000;
/** For `sapRequests` of the tools that ask for the state. */
export const STATE_REQUEST = {
  "In addition, if no call has read the state of External Logging in the last ten minutes": "1",
};
/** Per configuration, of which a process has one. Holds SAP's answers, not failures. */
const states = new WeakMap<object, { readonly until: number; readonly state: ExternalLoggingState }>();

function stateOf(data: unknown): ExternalLoggingState {
  const active = String((data as { Active?: unknown } | null | undefined)?.Active);
  return active === "true" ? "active" : active === "false" ? "inactive" : "unknown";
}

const hostOf = (config: EnvConfig | undefined) => (config?.cpi.url ? new URL(config.cpi.url).hostname : "");

/** The key is the name of the tenant, with which SAP's own hosts begin. To another name, a tenant answered 404. */
export const externalLoggingPath = (config: EnvConfig | undefined): string =>
  `/api/v1/ExternalLoggingActivationStatus${odataKey(hostOf(config).split(".")[0] || "tenant")}`;

/** Asks SAP whether messages are logged outside SAP, unless it said so in the last ten minutes. Never fails a diagnosis. */
export async function externalLogging(ctx: ToolContext): Promise<ExternalLoggingState> {
  const known = ctx.config && states.get(ctx.config);
  if (known && known.until > Date.now()) return known.state;

  let state: ExternalLoggingState;
  try {
    const res = await ctx.client.get<unknown>(externalLoggingPath(ctx.config));
    state = stateOf(res.data);
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    const status = err instanceof SapApiError ? err.status : undefined;
    // Behind a gateway the host doesn't name the tenant, so SAP may just not know the name in the key.
    const isNameInDoubt = status === 404 && !environmentAt(hostOf(ctx.config));
    if (isMissing(err) && !isNameInDoubt) state = "not_available";
    // Without the role ExternalLoggingActivationRead SAP keeps refusing. Anything else can pass.
    else if (isNameInDoubt || status === 403) state = "unknown";
    else return "unknown";
  }
  if (ctx.config) states.set(ctx.config, { until: Date.now() + STATE_TTL_MS, state });
  return state;
}

/** At ERROR, SAP keeps failed messages only; at NONE it keeps none. */
const KEEPS_FAILURES_ONLY: ReadonlySet<string> = new Set(["ERROR", "NONE"]);

const NOT_LOGGED =
  "or it wasn't logged: at log level NONE SAP keeps no message, at ERROR failed ones only, and External Logging can store messages outside SAP.";
const NOTHING_LOGGED = `SAP's log holds no message for this selection. Either none ran, ${NOT_LOGGED}`;
/** Older messages can still be processed in the window. */
const NONE_STARTED = `SAP's log holds no message of this selection that started in the window. Either there was none, ${NOT_LOGGED}`;
const FAILURES_ONLY =
  "Messages were logged at level ERROR, where SAP keeps failed messages only. How many succeeded isn't known, so there is no failure rate. A message that a retry delivered in the end can still show RETRY or FAILED.";
const LEVEL_UNKNOWN =
  "SAP's log holds messages with errors only and names no log level. Whether others succeeded isn't known, so there is no failure rate.";
const LOGGED_OUTSIDE =
  "External Logging is active: messages sent to the external system aren't stored at SAP, so this log may be incomplete.";
const FILTERED =
  "Only the messages that fit messageFilter are counted and shown. A message has these values once the integration flow has set them, so one that failed before that isn't among them.";
const RETENTION = "SAP keeps monitoring data for 30 days by default, so the older part of this window may be missing.";

/** Log levels of the messages found, as SAP names them. */
export function logLevelsOf(messages: readonly MplRecord[]): string[] {
  const levels = messages.flatMap(({ LogLevel: level }) =>
    typeof level === "string" && level ? [level.toUpperCase()] : [],
  );
  return [...new Set(levels)].sort();
}

export interface RateFacts {
  readonly failed: number;
  /** Messages of the window in any status. */
  readonly total: number;
  /** Those of them that failed, were escalated or are retried. */
  readonly withError: number;
  /** Log levels of the messages with an error. */
  readonly logLevels: readonly string[];
}

/** failed / total, or null with the reason when SAP's log doesn't hold the messages that succeeded. */
export function failureRate({ failed, total, withError, logLevels }: RateFacts): {
  rate: number | null;
  note?: string;
} {
  if (total === 0) return { rate: null, note: NONE_STARTED };
  if (logLevels.some((level) => KEEPS_FAILURES_ONLY.has(level))) return { rate: null, note: FAILURES_ONLY };
  // Other messages in the log, or a log level, show that SAP keeps the successful ones too.
  if (withError >= total && logLevels.length === 0) return { rate: null, note: LEVEL_UNKNOWN };
  return { rate: Math.round((failed / total) * 10_000) / 10_000 };
}

/**
 * Whether the log holds the messages that completed after this one. Its own log level tells; where SAP names none, the
 * log does if it can carry a failure rate. A level that was changed afterwards leaves no trace.
 */
export function keepsSuccesses(message: MplRecord, rate: number | null): boolean {
  const [level] = logLevelsOf([message]);
  return level ? !KEEPS_FAILURES_ONLY.has(level) : rate !== null;
}

export interface BasisFacts {
  readonly externalLogging: ExternalLoggingState;
  readonly window: TimeWindow;
  readonly logLevels?: readonly string[];
  /** The selection matched no message. */
  readonly nothingFound?: boolean;
  readonly note?: string;
  /** The messages of one interface were asked for. */
  readonly only?: MessageFilter | undefined;
}

/** The `basis` of a result: the log levels found, the state of External Logging and what follows from them. */
export function describeBasis(facts: BasisFacts) {
  const notes = [
    facts.note,
    facts.nothingFound && NOTHING_LOGGED,
    facts.only && FILTERED,
    facts.externalLogging === "active" && LOGGED_OUTSIDE,
    facts.window.from && facts.window.from.getTime() < Date.now() - 30 * DAY_MS && RETENTION,
  ].filter((note): note is string => Boolean(note));
  return compact({
    filteredBy: facts.only && filteredBy(facts.only),
    logLevels: facts.logLevels?.length ? facts.logLevels : undefined,
    externalLogging: facts.externalLogging,
    notes: notes.length > 0 ? notes : undefined,
  });
}

/** The basis with more notes, which come first: they are about this result, the others about SAP's log. */
export function withNotes(basis: ReturnType<typeof describeBasis>, notes: readonly string[]) {
  return notes.length > 0 ? { ...basis, notes: [...notes, ...(basis.notes ?? [])] } : basis;
}
