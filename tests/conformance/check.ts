/**
 * tests/conformance/check.ts
 *
 * Compares one recorded request with SAP's published operations (ADR 0015).
 */

import type { RecordedRequest } from "../characterization/harness.js";
import {
  batchParts,
  findOperations,
  isServiceRoot,
  matchesSegments,
  parsePath,
  type Operation,
} from "./definitions.js";
import { OPTION_EXCEPTIONS, REQUEST_EXCEPTIONS, type RequestException } from "./exceptions.js";

export interface Finding {
  /** What is wrong with the request; undefined when SAP publishes it. */
  readonly problem?: string;
  /** Set when an exception allows the request, or an option of it. */
  readonly exception?: RequestException;
}

const exceptionOperations = new Map<Operation, RequestException>(
  REQUEST_EXCEPTIONS.map((exception) => [
    {
      domain: exception.domain,
      file: "tests/conformance/exceptions.ts",
      method: exception.method,
      template: exception.template,
      servers: [exception.server],
      query: new Map(exception.query.map((name) => [name, { required: false }])),
      segments: parsePath(exception.template),
      csrf: false,
      batch: [],
    },
    exception,
  ]),
);

/** Values the caller handed to the tool; an option that carries one is passed on, not composed. */
function valuesOf(args: unknown): Set<string> {
  const values = new Set<string>();
  const visit = (value: unknown) => {
    if (value !== null && typeof value === "object") Object.values(value).forEach(visit);
    else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      values.add(String(value));
    }
  };
  visit(args);
  return values;
}

/** The exception for an option of this operation, if there is one. */
const optionException = (operation: Operation, name: string) =>
  OPTION_EXCEPTIONS.find(
    ({ domain, method, template, query }) =>
      domain === operation.domain &&
      method === operation.method &&
      template === operation.template &&
      query.includes(name),
  );

/**
 * SAP's page about query options lists them for the whole API and sends its readers to the definition of each resource
 * for those that it takes. A tenant answers 501 to the others, so the page doesn't count here:
 *   https://github.com/SAP-docs/btp-integration-suite/blob/main/docs/ISuite_Integrations_APIs/query-options-99f4b70.md
 * For fields and orders a definition often lists the values too.
 */
function queryProblems(operation: Operation, url: URL, passedOn: ReadonlySet<string>): string[] {
  const sent = [...url.searchParams];
  const names = new Set(sent.map(([name]) => name));
  const missing = [...operation.query].filter(([name, { required }]) => required && !names.has(name));
  const offered = (name: string) => operation.query.has(name) || optionException(operation, name) !== undefined;
  const composed = sent.filter(([, value]) => !passedOn.has(value));
  const unlisted = ([name, value]: readonly [string, string]) => {
    const { values } = operation.query.get(name) ?? {};
    // One option can hold several values, and "Status,LogEnd desc" is a single one of SAP's list.
    return !values || values.has(value) ? [] : value.split(",").filter((one) => !values.has(one) && !passedOn.has(one));
  };
  return [
    ...missing.map(([name]) => `required option ${name} is missing`),
    ...composed.filter(([name]) => !offered(name)).map(([name]) => `option ${name} is not offered`),
    ...composed.flatMap((option) =>
      unlisted(option).map((one) => `${one} is no value that SAP lists for ${option[0]}`),
    ),
  ];
}

/** Every request inside a batch is one that SAP shows in its example of that batch. */
function batchProblems(operation: Operation, request: RecordedRequest): string[] {
  if (operation.template !== "/$batch") return [];
  const parts = batchParts(request.body ?? "");
  const shown = parts.every((part) =>
    operation.batch.some((b) => b.method === part.method && matchesSegments(b.segments, part.segments)),
  );
  return parts.length > 0 && shown ? [] : ["SAP shows no such request inside a batch"];
}

/** The CSRF token comes from a GET of a service root whose definition tells callers to fetch it. */
function checkHandshake(operations: readonly Operation[], domain: string, request: RecordedRequest): Finding {
  const { pathname } = new URL(request.url);
  if (request.method !== "GET") return { problem: `CSRF handshake with ${request.method}, SAP documents GET` };
  const documented = operations.some(
    (o) => o.domain === domain && o.csrf && o.servers.some((server) => isServiceRoot(server, pathname)),
  );
  return documented ? {} : { problem: `no definition publishes a CSRF token at ${pathname}` };
}

export function checkRequest(
  operations: readonly Operation[],
  domain: string,
  request: RecordedRequest,
  args: unknown = {},
): Finding {
  if (request.kind === "token") return {};
  if (request.kind === "csrf") return checkHandshake(operations, domain, request);

  const url = new URL(request.url);
  const matches = findOperations([...operations, ...exceptionOperations.keys()], { domain, ...request });
  if (matches.length === 0) return { problem: "no published operation" };

  // Two definitions can hold the same path; one of them has to fit.
  const passedOn = valuesOf(args);
  const problems = matches.map((operation) => [
    ...queryProblems(operation, url, passedOn),
    ...batchProblems(operation, request),
  ]);
  const fitting = problems.findIndex((found) => found.length === 0);
  if (fitting === -1) return { problem: problems[0]?.join("; ") };
  const operation = matches[fitting] as Operation;
  const [byOption] = [...url.searchParams.keys()].flatMap((name) => optionException(operation, name) ?? []);
  return { exception: exceptionOperations.get(operation) ?? byOption };
}
