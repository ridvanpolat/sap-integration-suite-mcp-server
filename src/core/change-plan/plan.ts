/**
 * src/core/change-plan/plan.ts
 *
 * Plans a change without making it (docs/adr/0021, sections 1 and 2): lets the tool check its arguments,
 * reads what the change would meet in SAP, and hashes both. Nothing here sends anything but GET.
 */

import type { CallToolResult } from "@modelcontextprotocol/server";
import type { EnvConfig } from "../../config/env.js";
import type { Arguments } from "../agent-audit/identifiers.js";
import { refuseMask } from "../authorize.js";
import { canonicalDigest, NotCanonicalError } from "../canonical-json.js";
import { errorResult, SapApiError, ToolInputError } from "../errors.js";
import type { SapApiClient } from "../http/client.js";
import type { RequestContext } from "../http/types.js";
import type { ResultSource } from "../results.js";
import { hasMoreValues } from "../schema.js";
import type { ToolContext, ToolDefinition } from "../tools.js";
import { PlanningClient } from "./planning-client.js";
import { declaredFor, shownArguments, shownFields, shownRequest, type Shown, type ShownRequest } from "./shown.js";
import type { ChangeRequest, ChangeState, Details, Impact, Observed, StateReader } from "./state.js";

/** A call that would change something. */
export interface ChangeCall {
  readonly definition: ToolDefinition;
  /** As the tool gets them: checked, with defaults. */
  readonly args: Arguments;
  /** As the caller sent them. */
  readonly sent: unknown;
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

/**
 * Nobody reads as many values as this, and by default a result doesn't hold more (MCP_MAX_RESULT_BYTES). To show
 * all that fits into one call would keep the server busy for so long that its probes fail.
 */
const MAX_VALUES = 20_000;

/** Which change it is: the tenant, the service and its address, the tool and the arguments. */
export function requestDigest({ definition, args, service, client, source }: ChangeCall): string {
  if (hasMoreValues(args, MAX_VALUES)) {
    throw new ToolInputError(`This change can't be planned: its arguments have more than ${MAX_VALUES} values.`);
  }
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
// Observing
// ---------------------------------------------------------------------------

export interface Observation {
  /** Exactly what the second half of the digest covers. */
  readonly state: ChangeState;
  readonly stateDigest: string;
  /** Something in the state is masked, so a change of it goes unnoticed. */
  readonly masked: boolean;
  readonly change: ChangeRequest;
  /** Names of the arguments that the change doesn't use. */
  readonly unused: readonly string[];
  /** What the request doesn't tell a person. */
  readonly note?: string | undefined;
  /** What the change would touch and what else a person should see, with a note on what isn't known. */
  forPeople(): Promise<ForPeople>;
}

export interface ForPeople {
  readonly impact: Impact;
  readonly details: Details;
  readonly notes: readonly string[];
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

/** Runs the tool up to its first change. An answer instead of a request means that it refuses the call itself. */
async function firstChange({ definition, args, config, context }: ChangeCall, planning: PlanningClient) {
  const watched = watchArguments(args);
  const ctx: ToolContext = {
    client: planning,
    signal: context.signal,
    request: { ...context, readOnly: true },
    config,
    isPlan: true,
    ok: () => ({ content: [] }),
    answer: () => ({ content: [] }),
    page: () => ({ content: [] }),
    found: () => undefined,
    record: () => undefined,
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

async function readForPeople({ impact, details = {} }: Observed): Promise<ForPeople> {
  const notes: string[] = [];
  /** The digest doesn't cover it, so the plan is right without it as well. */
  const orNote = async <T extends object>(what: string, read: (() => Promise<T> | T) | undefined) => {
    try {
      return (await read?.()) ?? ({} as T);
    } catch (error) {
      if (!(error instanceof SapApiError)) throw error;
      notes.push(`${what} isn't known: SAP's answer was ${error.code}.`);
      return {} as T;
    }
  };
  const touched = await orNote("What the change would touch", impact);
  let shown: Omit<Details, "note"> = {};
  for (const [what, read] of Object.entries(details)) {
    const { note, ...found } = await orNote(what, read);
    shown = { ...shown, ...found };
    if (note) notes.push(note);
  }
  return { impact: touched, details: shown, notes };
}

/**
 * Reads what a change would meet. `refused` is the answer of a call that the tool wouldn't make. Rejects when
 * SAP refuses or fails a read: without its state there is no plan and no change.
 */
export async function observe(call: ChangeCall): Promise<Observation | { readonly refused: CallToolResult }> {
  const { definition, args } = call;
  const read = stateReaderOf(definition, args);
  if (!read) throw new Error(`${definition.name} doesn't say how to read the state of this change`);
  const masked = refuseMask(args);
  if (masked) return { refused: masked };
  const reading = call.client.withContext({ ...call.context, readOnly: true });
  const client = new PlanningClient(reading, (request) => void call.client.urlOf(request));
  const { change, unused, refused } = await firstChange(call, client);
  if (refused) return { refused };

  const observed = await read({ args, change, client });
  const { value: untrusted, masked: hidden } = shownFields(observed.state.untrusted ?? {}, definition);
  const state = { ...observed.state, ...(observed.state.untrusted && { untrusted }) };
  const { note } = observed;
  const stateDigest = canonicalDigest(state);
  const forPeople = () => readForPeople(observed);
  return { state, stateDigest, masked: hidden.length > 0, change, unused, note, forPeople };
}

/** What a person gets to see of a call. */
export interface ShownCall {
  /** The arguments that the change uses. */
  readonly args: Shown["value"];
  /** Names of those that the caller sent and the change doesn't use. They could only make it sound better. */
  readonly ignored: readonly string[];
  readonly request: ShownRequest;
  /** Something in `args` or `request` is masked. */
  readonly masked: boolean;
  /** An argument is a secret, whether the change uses it or not. The digest covers it. */
  readonly secret: boolean;
}

export function shownCall(call: ChangeCall, { change, unused }: Observation): ShownCall {
  const { definition, args, sent } = call;
  const wasSent = (name: string) => typeof sent === "object" && sent !== null && Object.hasOwn(sent, name);
  const isUsed = (name: string) => !unused.includes(name);
  const declared = declaredFor(definition, args);
  const [shown, request] = [shownArguments(args, declared), shownRequest(change, declared)];
  return {
    args: Object.fromEntries(Object.entries(shown.value).filter(([name]) => isUsed(name))),
    ignored: unused.filter(wasSent),
    request: request.value,
    masked: shown.masked.some(isUsed) || request.masked,
    secret: shown.masked.length > 0,
  };
}
