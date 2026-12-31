/**
 * src/core/agent-audit/identifiers.ts
 *
 * What an audit record shows of a call's arguments (docs/adr/0017, section 5): only those that name an
 * object in SAP, as each tool declares them, and of those only values that are one word. Everything
 * else is in the hash of the arguments.
 */

import type { ToolShape } from "../visibility.js";

/** The names of SAP's main objects in the field `sap`. All other objects are `targets`. */
export const sapObject = {
  package: "sap.ci.package.id",
  flow: "sap.ci.iflow.id",
  flowName: "sap.ci.iflow.name",
  message: "sap.ci.mpl.id",
  correlation: "sap.ci.correlation.id",
} as const;

/** A place in the record. Each dot leads into an object: `sap.ci.iflow.id` is `{"sap":{"ci":{"iflow":{"id":…}}}}`. */
export type IdentifierName = (typeof sapObject)[keyof typeof sapObject] | `targets.${string}`;

export type Arguments = Readonly<Record<string, unknown>>;

/** Names that a tool learns from SAP, by their place in the record. */
export type RecordedNames = Readonly<Partial<Record<IdentifierName, string | undefined>>>;

/** Where the value of an argument goes. A function says what the value names, from the other arguments. */
type Place = IdentifierName | ((value: string, args: Arguments) => readonly [IdentifierName, string]);

/** Calls of a tool, as the values that some of its parameters have. */
type Calls = Readonly<Record<string, readonly string[]>>;

/** An argument that not every call uses has the calls that do. For any other call it names nothing. */
export type Identifier = Place | { readonly place: Place; readonly calls: readonly Calls[] };

/** An identifier of some calls only, such as `usedBy({ action: ["list"] }, sapObject.package)`. */
export const usedBy = (calls: Calls | readonly Calls[], place: Place): Identifier => ({
  place,
  calls: Array.isArray(calls) ? (calls as readonly Calls[]) : [calls as Calls],
});

/** The host in a URL or an address, which says where data goes. The rest can hold a secret. */
export const hostIn =
  (name: IdentifierName): Place =>
  (address) => {
    const hosts = [address, `https://${address}`].map((url) => (URL.canParse(url) ? new URL(url).host : ""));
    return [name, hosts.find((host) => host !== "") ?? ""];
  };

/** The arguments of a tool that name an object in SAP. No other argument is ever shown. */
export type Identifiers<S extends ToolShape = ToolShape> = Readonly<
  Partial<Record<Extract<keyof S, string>, Identifier>>
>;

/** An identifier as shown: `null` for a value that isn't one word. */
type Shown = string | null;

interface SapObjects {
  [name: string]: Shown | SapObjects;
}

export interface Identified {
  readonly sap: Readonly<SapObjects>;
  readonly targets: Readonly<Record<string, Shown | readonly Shown[]>>;
  /** Entries of lists that would make the record too long. */
  readonly leftOut: number;
}

/** For all targets together. A record stays below 16 KB, where container runtimes split a line. */
const MAX_TARGET_BYTES = 8_000;

/** Up to 200 characters without white space, line breaks or characters that nobody sees. */
const WORD = /^[^\p{Separator}\p{Other}]{1,200}$/u;

export const oneWord = (value: string): Shown => (WORD.test(value) ? value : null);

/** Arguments as an object; what isn't one has none. */
export const asArguments = (sent: unknown): Arguments =>
  typeof sent === "object" && sent !== null && !Array.isArray(sent) ? (sent as Arguments) : {};

const hasValue = (value: unknown) => value !== undefined && value !== null && value !== "";

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8") + 1;

/** Sets a value inside nested objects, and adds those that are missing. */
function setIn(objects: SapObjects, [name = "", ...inner]: readonly string[], value: Shown): void {
  if (inner.length === 0) objects[name] = value;
  else setIn((objects[name] ??= {}) as SapObjects, inner, value);
}

/** The fields of a record with more names in them. They are shown like those among the arguments. */
export function withNames<T extends { readonly sap?: object | undefined; readonly targets?: object | undefined }>(
  record: T,
  names: RecordedNames,
): T {
  const added = { sap: structuredClone(record.sap ?? {}), targets: { ...record.targets } } as SapObjects;
  for (const [place, value] of Object.entries(names)) {
    if (value !== undefined) setIn(added, place.split("."), oneWord(value));
  }
  const { sap = {}, targets = {} } = added as Record<string, object>;
  const isThere = (objects: object) => Object.keys(objects).length > 0;
  return { ...record, sap: isThere(sap) ? sap : undefined, targets: isThere(targets) ? targets : undefined };
}

/** Whether the call is one of these. An action that the tool doesn't have can't rule that out. */
const isOneOf = (calls: readonly Calls[], schemas: ToolShape, args: Arguments) =>
  calls.some((call) =>
    Object.entries(call).every(([parameter, values]) => {
      const chosen = schemas[parameter]?.safeParse(args[parameter]);
      return !chosen?.success || values.some((value) => value === chosen.data);
    }),
  );

/** The identifiers among the arguments of a call. The call can be invalid, so they can be anything. */
export function identifiersOf(
  tool: { readonly inputSchema: ToolShape; readonly identifiers: Identifiers },
  args: Arguments,
): Identified {
  const sap: SapObjects = {};
  const targets: Record<string, Shown | Shown[]> = {};
  const lists: Array<readonly [name: string, entries: readonly unknown[]]> = [];
  for (const [parameter, identifier] of Object.entries(tool.identifiers)) {
    const value = args[parameter];
    if (!identifier || !hasValue(value)) continue;
    const { place: named, calls } =
      typeof identifier === "object" ? identifier : { place: identifier, calls: undefined };
    if (calls && !isOneOf(calls, tool.inputSchema, args)) continue;
    const valid = tool.inputSchema[parameter]?.safeParse(value).success === true;
    const text = valid && !Array.isArray(value) ? String(value) : "";
    const [place, shown] = typeof named === "function" ? named(text, args) : [named, text];
    const [group, ...path] = place.split(".");
    const [name = ""] = path;
    if (group === "sap") setIn(sap, path, oneWord(shown));
    else if (valid && Array.isArray(value)) lists.push([name, value]);
    else targets[name] = oneWord(shown);
  }
  let room = MAX_TARGET_BYTES - bytes(targets);
  let leftOut = 0;
  for (const [name, entries] of lists) {
    const list: Shown[] = [];
    for (const entry of entries) {
      const word = oneWord(String(entry));
      room -= bytes(word);
      if (room < 0) break;
      list.push(word);
    }
    targets[name] = list;
    leftOut += entries.length - list.length;
  }
  return { sap, targets, leftOut };
}
