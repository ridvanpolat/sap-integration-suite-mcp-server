/**
 * scripts/verify/calls.ts
 *
 * Calls every read action of the offered tools once, reads every resource, and notes the outcome. The
 * actions come from the tools' own input schemas, so a new one is part of the next run; the keys come
 * from the tenant (examples.ts).
 */

import type { Client } from "@modelcontextprotocol/client";
import { EXAMPLES, MORE_CALLS, type Args, type Entry } from "./examples.js";
import { shapeOf, type Shape } from "./names.js";
import type { Recorder } from "./recorder.js";

/** Parameters that decide what a tool reads: each combination of their values is one call. */
const CHOICES = ["category", "storeType", "action", "detail", "entity", "metric", "searchIn"];
/** Entries that are tried until one has something to read. */
const MAX_TRIES = 10;

interface Schema {
  readonly properties?: Readonly<Record<string, { readonly type?: unknown; readonly enum?: readonly unknown[] }>>;
  readonly required?: readonly string[];
}

export interface Call {
  readonly tool: string;
  readonly choice: string;
  readonly args: Args;
  readonly schema: Schema;
  readonly needsExample?: boolean;
}

export interface CallResult {
  readonly tool: string;
  readonly choice: string;
  /** `ok`, `ok, empty`, an error code in brackets, or why there was no call. */
  readonly outcome: string;
  readonly statuses?: readonly string[];
  readonly ms?: number;
  readonly shape?: Shape;
}

const NOTHING_TO_READ = "no example on this tenant";
const EMPTY = "ok, empty";
/** Which of two outcomes of a call says more. */
const rank = (outcome = "") => (outcome === "ok" ? 2 : outcome === EMPTY ? 1 : 0);
/** Longer than any retry of the server, so that its own outcome is seen. */
const TIMEOUT = { timeout: 600_000 };

/** Name of a call, as examples refer to it. */
export const nameOf = ({ tool, choice }: Pick<Call, "tool" | "choice">) => `${tool} ${choice}`.trim();

export function callsOf(tools: readonly { readonly name: string; readonly inputSchema: unknown }[]): Call[] {
  return tools.flatMap(({ name: tool, inputSchema }) => {
    const schema = inputSchema as Schema;
    let choices: Args[] = [{}];
    for (const parameter of CHOICES) {
      const values = schema.properties?.[parameter]?.enum;
      if (values) choices = choices.flatMap((args) => values.map((value) => ({ ...args, [parameter]: value })));
    }
    const listed = choices.map((args) => ({ tool, choice: Object.values(args).join(" "), args, schema }));
    return [...listed, ...MORE_CALLS.filter((call) => call.tool === tool).map((call) => ({ ...call, schema }))];
  });
}

interface Answer {
  readonly args: Args;
  readonly data: unknown;
}

const entriesOf = (data: unknown, list?: string): Entry[] => {
  const value = list ? (data as Entry | null)?.[list] : data;
  return (Array.isArray(value) ? value : [value]).filter((entry) => entry !== null && entry !== undefined);
};

/** Arguments for a call, one set per entry of the most specific earlier result that has all of them. */
function examplesFor(call: Call, answers: ReadonlyMap<string, Answer>): Args[] {
  const parameters = call.schema.properties ?? {};
  const known = (args: Args) => Object.entries(args).filter(([name]) => name in parameters);
  // SAP can send a number where the tool takes a text, and the other way round.
  const typed = (name: string, value: unknown) =>
    typeof value === "number" && parameters[name]?.type === "string"
      ? String(value)
      : typeof value === "string" && /^\d+$/.test(value) && parameters[name]?.type === "integer"
        ? Number(value)
        : value;
  for (const { from, list, take } of [...(EXAMPLES[nameOf(call)] ?? EXAMPLES[call.tool] ?? [])].reverse()) {
    const answer = from
      ? answers.get(from.replace(/\{(\w+)\}/, (_, name: string) => String(call.args[name])))
      : { args: {}, data: {} };
    if (!answer) continue;
    const found = entriesOf(answer.data, list)
      .map((entry) => ({
        ...Object.fromEntries(known(answer.args)),
        ...Object.fromEntries(
          Object.entries(take).map(([name, field]) => [
            name,
            typed(name, typeof field === "string" ? entry[field] : field(entry, call.args)),
          ]),
        ),
        ...call.args,
      }))
      .filter((args) =>
        Object.keys(take).every((name) => (args as Args)[name] !== undefined && (args as Args)[name] !== null),
      );
    if (found.length > 0) return found.slice(0, MAX_TRIES);
  }
  return [];
}

/** The JSON of a result without the note that can follow it; a text stays a text. */
function parse(text: string): unknown {
  try {
    return JSON.parse(text.replace(/\n\n\[Note: [^\]]*\]\s*$/, ""));
  } catch {
    return text;
  }
}

export interface RunOptions {
  readonly client: Client;
  readonly recorder: Recorder;
  readonly published: ReadonlySet<string>;
  /** Receives the text of an error, which can hold values of the tenant. */
  readonly onError: (call: string, text: string) => void;
}

/** Resources send requests of their own. Their errors come as a text without a code. */
export async function readResources(uris: readonly string[], options: RunOptions): Promise<CallResult[]> {
  const { client, recorder, published, onError } = options;
  const results: CallResult[] = [];
  for (const uri of uris) {
    const start = performance.now();
    const [content] = await client.readResource({ uri }, TIMEOUT).then(
      ({ contents }) => contents,
      (error: unknown) => [{ uri, mimeType: "text/plain", text: String(error) }],
    );
    const ms = performance.now() - start;
    const text = content && "text" in content ? content.text : "";
    const failed = content?.mimeType === "text/plain";
    if (failed) onError(uri, text);
    const shape = failed ? undefined : shapeOf(parse(text), published);
    const outcome = failed ? "error" : shape?.kind === "nothing" ? EMPTY : "ok";
    results.push({ tool: uri, choice: "resource", outcome, statuses: recorder.takeStatuses(), ms, shape });
  }
  return results;
}

export async function runCalls(calls: readonly Call[], options: RunOptions): Promise<CallResult[]> {
  const { client, recorder, published, onError } = options;
  const answers = new Map<string, Answer>();
  const results = new Map<Call, CallResult>();

  /** False when the call needs keys that no earlier result has. */
  const attempt = async (call: Call): Promise<boolean> => {
    const statuses: string[] = [];
    for (const args of [...(call.needsExample ? [] : [call.args]), ...examplesFor(call, answers)]) {
      if (call.schema.required?.some((name) => !(name in args))) continue;
      const start = performance.now();
      const { text, isError } = await client.callTool({ name: call.tool, arguments: { ...args } }, TIMEOUT).then(
        ({ content: [content], isError }) => ({ text: content?.type === "text" ? content.text : "", isError }),
        // One failed call must not cost the rest of the run.
        (error: unknown) => ({ text: String(error), isError: true }),
      );
      const ms = performance.now() - start;
      const sent = recorder.takeStatuses();
      const code = isError ? (/^\[([A-Z_]+)\]/.exec(text)?.[1] ?? "UNKNOWN") : undefined;
      // Refused before a request: the call lacks a key.
      if (code === "INVALID_REQUEST" && sent.length === 0) continue;
      if (code) onError(nameOf(call), text);

      statuses.push(...sent);
      const data = code ? undefined : parse(text);
      const shape = code ? undefined : shapeOf(data, published);
      const outcome = code ? `[${code}]` : shape?.kind === "nothing" ? EMPTY : "ok";
      if (!results.has(call) || rank(outcome) > rank(results.get(call)?.outcome)) {
        results.set(call, { tool: call.tool, choice: call.choice, outcome, statuses, ms, shape });
        if (!code) answers.set(nameOf(call), { args, data });
      }
      // Another entry can only help when this one had nothing to read.
      if (args === call.args || (outcome !== EMPTY && outcome !== "[UPSTREAM_NOT_FOUND]")) break;
    }
    return results.has(call);
  };

  // A result can hold the keys for calls that were refused before.
  let open = [...calls];
  for (let before = Infinity; open.length > 0 && open.length < before;) {
    before = open.length;
    const waiting: Call[] = [];
    for (const call of open) if (!(await attempt(call))) waiting.push(call);
    open = waiting;
  }
  return calls.map((call) => results.get(call) ?? { tool: call.tool, choice: call.choice, outcome: NOTHING_TO_READ });
}
