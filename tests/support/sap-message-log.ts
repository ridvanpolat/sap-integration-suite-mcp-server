/**
 * tests/support/sap-message-log.ts
 *
 * Stand-in for the message log of a tenant that keeps messages the way SAP documents it: at log level
 * ERROR only those with an error, at NONE none, whatever External Logging sends elsewhere. It answers
 * the filters, counts and pages the diagnostic tools ask for.
 *
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/setting-log-levels-4e6d3fc.md
 */

import type { StubResponder } from "../characterization/harness.js";

/** 2026-01-01T00:00:00Z, the instant `freezeNondeterminism` pins. */
export const NOW = Date.UTC(2026, 0, 1);
export const HOUR = 3_600_000;

export interface Run {
  readonly guid: string;
  readonly status?: string;
  /** When it started. */
  readonly hoursAgo?: number;
  /** How long it ran; a second when omitted. Null: SAP's log has no end for it. */
  readonly ranMs?: number | null;
  readonly flow?: string;
  readonly error?: string;
  readonly correlationId?: string;
  readonly orderNumber?: string;
  /** Log level of this message; the level of the tenant when omitted. */
  readonly level?: string | null;
  readonly customStatus?: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface MessageLogOptions {
  /** Everything that ran, whether SAP's log holds it or not. */
  readonly runs?: readonly Run[];
  /** Runs that arrive while a report is made: SAP's log has them from the first request for a status on. */
  readonly arriving?: readonly Run[];
  readonly logLevel?: string | null;
  /** State of External Logging, or the answer of a tenant that doesn't tell. */
  readonly externalLogging?: boolean | Response | (() => Response);
  /** Status of the deployed integration flows; null: none is deployed. */
  readonly deployment?: string | null;
  /** What a list gives as the number of all matches, for a tenant that leaves it out or says something else. */
  readonly inlineCount?: string | null | ((entries: number) => string);
  // SAP doesn't document the next three.
  /** Where a list of the latest has the runs without an end; first when omitted. Among them the oldest leads. */
  readonly withoutEnd?: "first" | "last";
  /** Compares the times in a filter by the second, not by the millisecond. */
  readonly wholeSeconds?: boolean;
  /** Sorts by the second. Within one, the message that started first leads. */
  readonly sortsWholeSeconds?: boolean;
  /** Which of two messages with the same end comes first: the one that started first, or each time another one. */
  readonly ties?: "start" | "changing";
  /** Entries that SAP returns at once: 1,000, as documented. */
  readonly pageSize?: number;
}

/** Statuses SAP gives a message after an error. */
const WITH_ERROR = new Set(["FAILED", "RETRY", "ESCALATED"]);

const json = (d: unknown) => Response.json({ d });
const list = (results: readonly unknown[]) => json({ results });
const text = (body: string) => new Response(body, { headers: { "content-type": "text/plain" } });
export const sapError = (status: number, message = "Refused") =>
  Response.json({ error: { code: String(status), message: { lang: "en", value: message } } }, { status });

/** So many messages of one kind, each a few seconds older than the one before. */
export const runs = (count: number, run: Omit<Run, "guid"> = {}, prefix = run.status ?? "ok"): Run[] =>
  Array.from({ length: count }, (_, i) => ({
    guid: `${prefix}${i}`,
    ...run,
    hoursAgo: (run.hoursAgo ?? 1) + i / 1000,
  }));

/** A run that ended so long ago. Without an end it started then. */
export const ended = (msAgo: number, run: Partial<Run> = {}): Run => {
  const ranMs = run.ranMs === undefined ? 1000 : run.ranMs;
  return { guid: `at${msAgo}`, ...run, ranMs, hoursAgo: (msAgo + (ranMs ?? 0)) / HOUR };
};

export const startOf = (run: Run) => NOW - Math.round((run.hoursAgo ?? 1) * HOUR);
/** For a run without an end, its start. */
export const endOf = (run: Run) => startOf(run) + (run.ranMs === undefined ? 1000 : (run.ranMs ?? 0));

/** The message as SAP gives it. `selected` names its properties; related ones come only if they are `expanded`. */
function record(run: Run, logLevel: string | null, selected?: string | null, expanded?: string | null) {
  const all = { ...propertiesOf(run, logLevel), CustomHeaderProperties: headersOf(run, expanded) };
  const names = selected?.split(",");
  return names ? Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name))) : all;
}

function headersOf({ guid, headers = {} }: Run, expanded?: string | null) {
  if (expanded !== "CustomHeaderProperties") return { __deferred: { uri: `MessageProcessingLogs('${guid}')/…` } };
  const results = Object.entries(headers).map(([Name, Value], index) => ({ Id: `${guid}-${index}`, Name, Value }));
  return { results };
}

function propertiesOf(run: Run, logLevel: string | null) {
  const flow = run.flow ?? "acme_orders";
  return {
    MessageGuid: run.guid,
    ...(run.correlationId && { CorrelationId: run.correlationId }),
    ...(run.orderNumber && { ApplicationMessageId: run.orderNumber }),
    IntegrationFlowName: flow,
    IntegrationArtifact: { Id: flow, Name: flow, PackageId: "acme" },
    Status: run.status ?? "COMPLETED",
    ...(run.customStatus && { CustomStatus: run.customStatus }),
    LogLevel: run.level === undefined ? logLevel : run.level,
    LogStart: `/Date(${startOf(run)})/`,
    LogEnd: run.ranMs === null ? null : `/Date(${endOf(run)})/`,
  };
}

/** What SAP keeps of the runs. */
function kept(options: MessageLogOptions): Run[] {
  return [...(options.runs ?? []), ...(options.arriving ?? [])].filter((run) => {
    const level = (run.level ?? options.logLevel ?? "INFO").toUpperCase();
    return level !== "NONE" && (level !== "ERROR" || WITH_ERROR.has(run.status ?? "COMPLETED"));
  });
}

function matches(run: Run, filter: string, wholeSeconds = false): boolean {
  const compared = (ms: number) => (wholeSeconds ? Math.floor(ms / 1000) * 1000 : ms);
  return filter.split(" and ").every((clause) => {
    const [property, , literal = ""] = clause.split(" ");
    const value = literal.replace(/^(?:datetime)?'|'$/g, "");
    const limit = Date.parse(`${value}Z`);
    if (clause.startsWith("LogStart ge ")) return compared(startOf(run)) >= limit;
    if (clause.startsWith("LogStart lt ")) return compared(startOf(run)) < limit;
    if (clause.startsWith("LogEnd ge ")) return run.ranMs !== null && compared(endOf(run)) >= limit;
    if (clause.startsWith("LogEnd lt ")) return run.ranMs !== null && compared(endOf(run)) < limit;
    if (property === "Status") return (run.status ?? "COMPLETED") === value;
    if (property === "IntegrationFlowName") return (run.flow ?? "acme_orders") === value;
    if (property === "MessageGuid") return run.guid === value;
    if (property === "CorrelationId") return run.correlationId === value;
    if (property === "ApplicationMessageId") return run.orderNumber === value;
    throw new Error(`The stub does not know the clause: ${clause}`);
  });
}

/** A number that depends on the run and on the list it stands in. */
const lot = (run: Run, list: number) => [...run.guid].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) % 65_521, list);

/** The orders of SAP's definition that the tools use. `list` numbers the lists that were asked for. */
function orders(options: MessageLogOptions, list: number): Readonly<Record<string, (a: Run, b: Run) => number>> {
  const { withoutEnd = "first", sortsWholeSeconds = false, ties = "start" } = options;
  const tie = (a: Run, b: Run) =>
    ties === "start" ? startOf(a) - startOf(b) : lot(a, list * 7_919) - lot(b, list * 7_919);
  const noEnd = withoutEnd === "first" ? Number.MAX_SAFE_INTEGER : 0;
  const sorted = (ms: number) => (sortsWholeSeconds ? Math.floor(ms / 1000) : ms);
  const end = (run: Run) => (run.ranMs === null ? noEnd : sorted(endOf(run)));
  return {
    LogStart: (a, b) => startOf(a) - startOf(b),
    "LogStart desc": (a, b) => startOf(b) - startOf(a),
    LogEnd: (a, b) => end(a) - end(b) || tie(a, b),
    "LogEnd desc": (a, b) => end(b) - end(a) || tie(a, b),
  };
}

export function sapMessageLog(options: MessageLogOptions): StubResponder {
  const logLevel = options.logLevel === undefined ? "INFO" : options.logLevel;
  const { pageSize = 1000 } = options;
  const log = kept(options).sort((a, b) => startOf(b) - startOf(a));
  let lists = 0;
  return ({ url }) => {
    const path = decodeURIComponent(url.pathname);
    const option = (name: string) => url.searchParams.get(name);
    const page = <T>(entries: readonly T[]) => {
      const skip = Number(option("$skip") ?? 0);
      return entries.slice(skip, skip + Math.min(Number(option("$top") ?? pageSize), pageSize));
    };

    if (path.includes("/ExternalLoggingActivationStatus(")) {
      const state = options.externalLogging ?? false;
      if (typeof state === "function") return state();
      return state instanceof Response ? state.clone() : json({ Id: "TENANT", Active: state });
    }
    if (path.endsWith("/MessageProcessingLogs") || path.endsWith("/MessageProcessingLogs/$count")) {
      const filter = option("$filter") ?? "";
      const known = filter.includes("Status eq ") ? log : log.filter((run) => !options.arriving?.includes(run));
      const found = filter ? known.filter((run) => matches(run, filter, options.wholeSeconds)) : known;
      if (path.endsWith("/$count")) return text(String(found.length));
      // SAP's link to the next page goes on with the same list.
      const [listed = ++lists, before = 0] = (option("$skiptoken")?.split("-") ?? []).map(Number);
      const order = orders(options, listed)[option("$orderby") ?? "LogStart desc"];
      if (!order) throw new Error(`The stub does not know the order: ${option("$orderby")}`);
      const sorted = [...found].sort(order).slice(before);
      const entries = page(sorted).map((run) => record(run, logLevel, option("$select"), option("$expand")));
      const { inlineCount = String(found.length) } = options;
      const count = typeof inlineCount === "function" ? inlineCount(entries.length) : inlineCount;
      const wanted = Math.min(sorted.length, Number(option("$top") ?? Number.POSITIVE_INFINITY) - before);
      const next = entries.length < wanted && !option("$skip") ? `${listed}-${before + entries.length}` : undefined;
      return json({
        results: entries,
        ...(option("$inlinecount") && typeof count === "string" && { __count: count }),
        ...(next && { __next: `https://tenant.example.test${url.pathname}?$skiptoken=${next}` }),
      });
    }
    if (path.endsWith("/MessageProcessingLogCustomHeaderProperties")) {
      const wanted = /^Name eq '(.*)' and Value eq '(.*)'$/.exec(option("$filter") ?? "");
      const found = log.filter((run) => wanted && run.headers?.[wanted[1] ?? ""] === wanted[2]);
      return list(page(found).map((run) => ({ Id: run.guid, Log: record(run, logLevel) })));
    }
    const message = /\/MessageProcessingLogs\('([^']+)'\)\/ErrorInformation(\/\$value)?$/.exec(path);
    if (message) {
      const run = log.find((entry) => entry.guid === message[1]);
      if (!run?.error) return sapError(404, "Not found");
      return message[2]
        ? text(run.error)
        : json({ MessageGuid: run.guid, Type: "HTTP", LastErrorModelStepId: "Step_3" });
    }
    if (/\/IntegrationRuntimeArtifacts\('[^']+'\)$/.test(path)) {
      const status = options.deployment === undefined ? "STARTED" : options.deployment;
      return status === null ? sapError(404, "Not found") : json({ Id: "acme_orders", Status: status });
    }
    return undefined;
  };
}
