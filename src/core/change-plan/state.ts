/**
 * src/core/change-plan/state.ts
 *
 * What a change would meet in SAP (docs/adr/0021, section 2). Each tool declares for each of its
 * changes how to read that: the digest of a plan covers the state, so a change is made only as long
 * as SAP is still as the plan showed it. Whatever changes by itself is `impact` and not covered.
 */

import type { Arguments } from "../agent-audit/identifiers.js";
import { SapApiError } from "../errors.js";
import type { RequestOptions, SapClient } from "../http/types.js";

export const PLAN_TOOL_NAME = "sap_plan_change";

/** For a change that was approved in another state, with the code `PLAN_STALE`. */
export const STATE_CHANGED =
  "SAP has changed since this change was approved, so nothing was changed. It needs a new plan and a new approval.";

/** The first request with which a tool would change something. */
export interface ChangeRequest extends Readonly<Pick<RequestOptions, "query" | "headers" | "body">> {
  readonly method: string;
  readonly path: string;
}

export interface StateInput {
  /** The arguments as the tool gets them. */
  readonly args: Arguments;
  readonly change: ChangeRequest;
  /** Sends GET and nothing else. */
  readonly client: SapClient;
}

/** The field names are those of the plan. Text that somebody else can write stands in `untrusted`. */
export interface ChangeState {
  /** False when SAP offers no read for what the change does. */
  readonly checked: boolean;
  /** Why it isn't checked, or what of it isn't. */
  readonly reason?: string;
  /** Which object `exists` and `untrusted` are about, if it isn't the one that the call makes or changes. */
  readonly object?: string;
  readonly exists?: boolean;
  readonly content_hash?: string;
  readonly deployed_at?: string;
  readonly untrusted?: Readonly<Record<string, unknown>>;
}

/** Numbers, and codes that SAP's runtime sets. */
export type Impact = Readonly<Record<string, number | string | undefined>>;

/** A file that differs between two states of an artifact. */
export interface ChangedFile {
  readonly change: "added" | "removed" | "changed";
  readonly path: string;
}

/** What a person should see besides, all of it text of others. It follows from what the digest covers. */
export interface Details {
  /** What the change does to the text of a file, line by line. */
  readonly difference?: string | undefined;
  /** The files that differ between what gets deployed and what runs. */
  readonly not_deployed_yet?: readonly ChangedFile[] | undefined;
  /** The latest check of the version that gets deployed against SAP's design guidelines. */
  readonly guidelines?: { readonly status?: string | undefined; readonly checked_at?: string | undefined } | undefined;
  /** What of it isn't known, in this server's words. */
  readonly note?: string | undefined;
}

export interface Observed {
  readonly state: ChangeState;
  /** What the request doesn't tell a person, in this server's words. */
  readonly note?: string | undefined;
  /** Read only when somebody will see it. */
  readonly impact?: () => Promise<Impact> | Impact;
  /** By what isn't known when SAP refuses the read, as the start of a sentence. */
  readonly details?: Readonly<Record<string, () => Promise<Details> | Details>>;
}

export type StateReader = (input: StateInput) => Promise<Observed>;

/** One for each value of `action` that changes something, or one for a tool whose changes are all alike. */
export type ChangeStates = StateReader | Readonly<Record<string, StateReader>>;

/** What SAP answers, or undefined when it says that there is no such thing. */
export async function ifThere<T>(answer: Promise<{ readonly data: T }>): Promise<{ readonly data: T } | undefined> {
  try {
    return await answer;
  } catch (error) {
    if (error instanceof SapApiError && error.status === 404) return undefined;
    throw error;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Links to other objects and the protocol's own fields. Only the type says something about the object. */
const isLink = (name: string, value: unknown) =>
  name === "__metadata" || /@odata\.(?!type$)/.test(name) || (isObject(value) && "__deferred" in value);

/** An object as SAP returns it, without links and without the fields named, wherever in it they are. */
function withoutLinks(value: unknown, without: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutLinks(item, without));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name, field]) => !without.has(name) && !isLink(name, field))
      .map(([name, field]) => [name, withoutLinks(field, without)]),
  );
}

/** A status that SAP's runtime sets, as one word. */
const STATUS = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function impactValue(field: unknown): number | string | undefined {
  // SAP writes some numbers as text.
  if (field !== "" && field !== null && Number.isFinite(Number(field))) return Number(field);
  return typeof field === "string" && STATUS.test(field) ? field : undefined;
}

interface TargetOptions {
  /** Where the object is, when SAP offers no read at the address of the change. */
  readonly at?: (args: Arguments, change: ChangeRequest) => string;
  /** Fields that change by themselves, wherever in the object they are. */
  readonly without?: readonly string[];
  /** Fields that change by themselves and say what the change touches, by their name in the plan. */
  readonly impact?: Readonly<Record<string, string>>;
  /** For objects whose fields are the business of a running flow: only whether it is there. */
  readonly existenceOnly?: true;
  /** The object's name in a sentence, for a call that makes or starts something of another kind. */
  readonly object?: string;
  /** See `Observed.note`. */
  readonly note?: string | ((change: ChangeRequest) => string | undefined);
}

/** For an update that names some fields only, where SAP's definition leaves open what happens to the others. */
export const OTHER_FIELDS_UNKNOWN = "SAP doesn't say whether it keeps the fields that aren't sent.";

/** The object that the change is about. One that a call creates isn't there yet. */
export function target(options: TargetOptions = {}): StateReader {
  const { at, without = [], impact = {}, existenceOnly, object } = options;
  const leftOut = new Set([...without, ...Object.values(impact)]);
  return async ({ args, change, client }) => {
    const note = typeof options.note === "function" ? options.note(change) : options.note;
    const found = await ifThere(client.get<unknown>(at ? at(args, change) : change.path));
    const about = { checked: true, ...(object && { object }) };
    if (!found) return { state: { ...about, exists: false }, note };
    const { data } = found;
    const fields = isObject(data) ? data : {};
    const untrusted = withoutLinks(isObject(data) ? data : { value: data }, leftOut) as Record<string, unknown>;
    return {
      state: { ...about, exists: true, ...(!existenceOnly && { untrusted }) },
      note,
      impact: () =>
        Object.fromEntries(Object.entries(impact).map(([name, field]) => [name, impactValue(fields[field])])),
    };
  };
}

/** For a change that SAP offers no read for. The reason is shown to whoever approves it. */
export const unchecked =
  (reason: string): StateReader =>
  () =>
    Promise.resolve({ state: { checked: false, reason } });
