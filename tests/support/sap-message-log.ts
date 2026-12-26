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
  readonly headers?: Readonly<Record<string, string>>;
}

export interface MessageLogOptions {
  /** Everything that ran, whether SAP's log holds it or not. */
  readonly runs?: readonly Run[];
  readonly logLevel?: string | null;
  /** State of External Logging, or the answer of a tenant that doesn't tell. */
  readonly externalLogging?: boolean | Response | (() => Response);
  /** Status of the deployed integration flows; null: none is deployed. */
  readonly deployment?: string | null;
  /** What a list gives as the number of all matches, for a tenant that leaves it out or says something else. */
  readonly inlineCount?: string | null;
}

/** Statuses SAP gives a message after an error. */
const WITH_ERROR = new Set(["FAILED", "RETRY", "ESCALATED"]);

const json = (d: unknown) => Response.json({ d });
const list = (results: readonly unknown[], count?: string | null) =>
  json({ results, ...(count && { __count: count }) });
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

export const startOf = (run: Run) => NOW - Math.round((run.hoursAgo ?? 1) * HOUR);
/** For a run without an end, its start. */
export const endOf = (run: Run) => startOf(run) + (run.ranMs === undefined ? 1000 : (run.ranMs ?? 0));

function record(run: Run, logLevel: string | null) {
  const flow = run.flow ?? "acme_orders";
  return {
    MessageGuid: run.guid,
    ...(run.correlationId && { CorrelationId: run.correlationId }),
    ...(run.orderNumber && { ApplicationMessageId: run.orderNumber }),
    IntegrationFlowName: flow,
    IntegrationArtifact: { Id: flow, Name: flow, PackageId: "acme" },
    Status: run.status ?? "COMPLETED",
    LogLevel: run.level === undefined ? logLevel : run.level,
    LogStart: `/Date(${startOf(run)})/`,
    LogEnd: run.ranMs === null ? null : `/Date(${endOf(run)})/`,
  };
}

/** What SAP keeps of the runs. */
function kept(options: MessageLogOptions): Run[] {
  return (options.runs ?? []).filter((run) => {
    const level = (run.level ?? options.logLevel ?? "INFO").toUpperCase();
    return level !== "NONE" && (level !== "ERROR" || WITH_ERROR.has(run.status ?? "COMPLETED"));
  });
}

function matches(run: Run, filter: string): boolean {
  return filter.split(" and ").every((clause) => {
    const [property, , literal = ""] = clause.split(" ");
    const value = literal.replace(/^(?:datetime)?'|'$/g, "");
    const limit = Date.parse(`${value}Z`);
    if (clause.startsWith("LogStart ge ")) return startOf(run) >= limit;
    if (clause.startsWith("LogStart lt ")) return startOf(run) < limit;
    if (clause.startsWith("LogEnd gt ")) return run.ranMs !== null && endOf(run) > limit;
    if (property === "Status") return (run.status ?? "COMPLETED") === value;
    if (property === "IntegrationFlowName") return (run.flow ?? "acme_orders") === value;
    if (property === "MessageGuid") return run.guid === value;
    if (property === "CorrelationId") return run.correlationId === value;
    if (property === "ApplicationMessageId") return run.orderNumber === value;
    throw new Error(`The stub does not know the clause: ${clause}`);
  });
}

/** SAP doesn't say where runs without an end stand. Here they come first when the latest do. */
const endInOrder = (run: Run) => (run.ranMs === null ? Number.MAX_SAFE_INTEGER : endOf(run));

/** The orders of SAP's definition that the tools use. */
const ORDERS: Readonly<Record<string, (a: Run, b: Run) => number>> = {
  LogStart: (a, b) => startOf(a) - startOf(b),
  "LogStart desc": (a, b) => startOf(b) - startOf(a),
  LogEnd: (a, b) => endInOrder(a) - endInOrder(b),
  "LogEnd desc": (a, b) => endInOrder(b) - endInOrder(a),
};

export function sapMessageLog(options: MessageLogOptions): StubResponder {
  const logLevel = options.logLevel === undefined ? "INFO" : options.logLevel;
  const log = kept(options).sort((a, b) => startOf(b) - startOf(a));
  return ({ url }) => {
    const path = decodeURIComponent(url.pathname);
    const option = (name: string) => url.searchParams.get(name);
    const page = <T>(entries: readonly T[]) => {
      const skip = Number(option("$skip") ?? 0);
      return entries.slice(skip, skip + Math.min(Number(option("$top") ?? 1000), 1000));
    };

    if (path.includes("/ExternalLoggingActivationStatus(")) {
      const state = options.externalLogging ?? false;
      if (typeof state === "function") return state();
      return state instanceof Response ? state.clone() : json({ Id: "TENANT", Active: state });
    }
    if (path.endsWith("/MessageProcessingLogs") || path.endsWith("/MessageProcessingLogs/$count")) {
      const filter = option("$filter");
      const found = filter ? log.filter((run) => matches(run, filter)) : log;
      if (path.endsWith("/$count")) return text(String(found.length));
      const order = ORDERS[option("$orderby") ?? "LogStart desc"];
      if (!order) throw new Error(`The stub does not know the order: ${option("$orderby")}`);
      const entries = page([...found].sort(order)).map((run) => record(run, logLevel));
      const { inlineCount = String(found.length) } = options;
      return list(entries, option("$inlinecount") && inlineCount);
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
