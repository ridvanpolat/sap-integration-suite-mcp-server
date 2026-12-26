/**
 * src/core/change-plan/plan.ts
 *
 * Plans a change without making it (docs/adr/0021, sections 1 and 2): lets the tool check its arguments,
 * reads what the change would meet in SAP, and hashes both. Nothing here sends anything but GET.
 */

import { createHash } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { EnvConfig } from "../../config/env.js";
import type { Arguments } from "../agent-audit/identifiers.js";
import { canonicalDigest, NotCanonicalError } from "../canonical-json.js";
import { errorResult, SapApiError, ToolInputError } from "../errors.js";
import type { SapApiClient } from "../http/client.js";
import type { RequestContext, SapClient } from "../http/types.js";
import { redactSensitive } from "../redaction.js";
import type { ResultSource } from "../results.js";
import type { ToolContext, ToolDefinition } from "../tools.js";
import { PlanningClient } from "./planning-client.js";
import type { ChangeState, Impact, Observed, StateReader } from "./state.js";

/** A call that would change something. */
export interface ChangeCall {
  readonly definition: ToolDefinition;
  /** As the tool gets them: checked, with defaults. */
  readonly args: Arguments;
  /** Key of the service in the manifest. */
  readonly service: string;
  readonly client: SapApiClient;
  /** The names of the deployment. Its tenant (MCP_TENANT) is part of the digest. */
  readonly source: ResultSource | undefined;
  readonly config: EnvConfig | undefined;
  readonly context: RequestContext & { readonly signal: AbortSignal };
}

/** Two SHA-256 values, each in hexadecimal digits: `<request>.<state>`. */
export const DIGEST = /^[0-9a-f]{64}\.[0-9a-f]{64}$/;

/** Which change it is: the tenant, the service and its address, the tool and the arguments. */
export function requestDigest({ definition, args, service, client, source }: ChangeCall): string {
  try {
    return canonicalDigest({
      tenant: source?.tenant,
      service,
      address: client.address,
      tool: definition.name,
      arguments: args,
    });
  } catch (error) {
    if (!(error instanceof NotCanonicalError)) throw error;
    throw new ToolInputError(`This change can't be planned: its arguments have ${error.message}.`);
  }
}

// ---------------------------------------------------------------------------
// What a person gets to see
// ---------------------------------------------------------------------------

/** Longer texts are files and message bodies. */
const MAX_TEXT = 2_000;
const KEPT = 200;

function shortened(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(shortened);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([name, field]) => [name, shortened(field)]));
  }
  if (typeof value !== "string" || value.length <= MAX_TEXT) return value;
  const hash = createHash("sha256").update(value, "utf8").digest("hex");
  return `${value.slice(0, KEPT)}… [${value.length} characters, SHA-256 ${hash}]`;
}

export interface Shown {
  readonly value: Readonly<Record<string, unknown>>;
  readonly masked: boolean;
}

/** Secrets are always masked, whatever MCP_REDACT_SECRETS says: a plan is made to be passed on. */
export function shownFields(fields: Arguments, { redactKeys }: Pick<ToolDefinition, "redactKeys">): Shown {
  const value = redactSensitive(fields, { extraKeys: redactKeys });
  return {
    value: shortened(value) as Shown["value"],
    masked: JSON.stringify(value) !== JSON.stringify(fields),
  };
}

// ---------------------------------------------------------------------------
// Observing
// ---------------------------------------------------------------------------

export interface Observation {
  /** Exactly what the second half of the digest covers. */
  readonly state: ChangeState;
  readonly stateDigest: string;
  /** Something in the state is masked, so a change of it goes unnoticed. */
  readonly masked: boolean;
  /** Names of the arguments that the change doesn't use. */
  readonly unused: readonly string[];
  /** Those of them that aren't defaults. The caller wrote them, and could make the change sound better with them. */
  readonly ignored: readonly string[];
  /** What the change would touch, with a note on what isn't known. */
  impact(): Promise<{ readonly impact: Impact; readonly note?: string }>;
}

/** How to read the state that a call meets. */
export function stateReaderOf({ changes }: ToolDefinition, args: Arguments): StateReader | undefined {
  if (typeof changes === "function" || changes === undefined) return changes;
  const action = args["action"];
  return typeof action === "string" && Object.hasOwn(changes, action) ? changes[action] : undefined;
}

/** The arguments of a call, and which of them its tool hasn't looked at. */
export function watchArguments(args: Arguments): { readonly args: Arguments; readonly unused: () => string[] } {
  const unread = new Set<string | symbol>(Object.keys(args));
  const watched = new Proxy(args, {
    get(target, name): unknown {
      unread.delete(name);
      return Reflect.get(target, name);
    },
    has(target, name) {
      unread.delete(name);
      return Reflect.has(target, name);
    },
    // Whoever lists them may do anything with them.
    ownKeys(target) {
      unread.clear();
      return Reflect.ownKeys(target);
    },
  });
  return { args: watched, unused: () => Object.keys(args).filter((name) => unread.has(name)) };
}

/** An argument has the value that the tool gives it when the caller leaves it out. */
function isDefault(name: string, value: unknown, { inputSchema }: ToolDefinition): boolean {
  const parsed = inputSchema[name]?.safeParse(undefined);
  return parsed?.success === true && JSON.stringify(parsed.data) === JSON.stringify(value);
}

/** Runs the tool up to its first change. An answer instead of a request means that it refuses the call itself. */
async function firstChange({ definition, args, config, context }: ChangeCall, client: SapClient) {
  const planning = new PlanningClient(client);
  const watched = watchArguments(args);
  const ctx: ToolContext = {
    client: planning,
    signal: context.signal,
    request: { ...context, readOnly: true },
    config,
    ok: () => ({ content: [] }),
    found: () => undefined,
    fail: errorResult,
  };
  let answer: CallToolResult | undefined;
  try {
    answer = await definition.handler(watched.args, ctx);
  } catch (error) {
    if (!planning.change) throw error;
  }
  if (planning.change) return { change: planning.change, unused: watched.unused() };
  return { refused: answer?.isError ? answer : errorResult("INVALID_REQUEST", "This call wouldn't change anything.") };
}

async function readImpact(observed: Observed): Promise<{ impact: Impact; note?: string }> {
  try {
    return { impact: (await observed.impact?.()) ?? {} };
  } catch (error) {
    // The digest doesn't cover it, so the plan is right without it as well.
    if (!(error instanceof SapApiError)) throw error;
    return { impact: {}, note: `What the change would touch isn't known: SAP's answer was ${error.code}.` };
  }
}

/**
 * Reads what a change would meet. `refused` is the answer of a call that the tool wouldn't make. Rejects when
 * SAP refuses or fails a read: without its state there is no plan and no change.
 */
export async function observe(call: ChangeCall): Promise<Observation | { readonly refused: CallToolResult }> {
  const { definition, args } = call;
  const read = stateReaderOf(definition, args);
  if (!read) throw new Error(`${definition.name} doesn't say how to read the state of this change`);
  const client = call.client.withContext({ ...call.context, readOnly: true });
  const { change, unused, refused } = await firstChange(call, client);
  if (refused) return { refused };

  const observed = await read({ args, change, client });
  const ignored = unused.filter((name) => !isDefault(name, args[name], definition));
  const { value: untrusted, masked } = shownFields(observed.state.untrusted ?? {}, definition);
  const state = { ...observed.state, ...(observed.state.untrusted && { untrusted }) };
  return { state, stateDigest: canonicalDigest(state), masked, unused, ignored, impact: () => readImpact(observed) };
}
