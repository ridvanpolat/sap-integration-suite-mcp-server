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
  package: "sap.package_id",
  flow: "sap.integration_flow_id",
  flowName: "sap.integration_flow_name",
  message: "sap.message_guid",
  correlation: "sap.correlation_id",
} as const;

/** A place in the record. */
export type IdentifierName = (typeof sapObject)[keyof typeof sapObject] | `targets.${string}`;

export type Arguments = Readonly<Record<string, unknown>>;

/** Where the value of an argument goes. A function says what the value names, from the other arguments. */
export type Identifier = IdentifierName | ((value: string, args: Arguments) => readonly [IdentifierName, string]);

/** The arguments of a tool that name an object in SAP. No other argument is ever shown. */
export type Identifiers<S extends ToolShape = ToolShape> = Readonly<
  Partial<Record<Extract<keyof S, string>, Identifier>>
>;

/** An identifier as shown: `null` for a value that isn't one word. */
type Shown = string | null;

export interface Identified {
  readonly sap: Readonly<Record<string, Shown>>;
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

/** The identifiers among the arguments of a call. The call can be invalid, so they can be anything. */
export function identifiersOf(
  tool: { readonly inputSchema: ToolShape; readonly identifiers: Identifiers },
  args: Arguments,
): Identified {
  const sap: Record<string, Shown> = {};
  const targets: Record<string, Shown | Shown[]> = {};
  const lists: Array<readonly [name: string, entries: readonly unknown[]]> = [];
  for (const [parameter, identifier] of Object.entries(tool.identifiers)) {
    const value = args[parameter];
    if (!identifier || !hasValue(value)) continue;
    const valid = tool.inputSchema[parameter]?.safeParse(value).success === true;
    const text = valid && !Array.isArray(value) ? String(value) : "";
    const [place, shown] = typeof identifier === "function" ? identifier(text, args) : [identifier, text];
    const [group, name = ""] = place.split(".");
    if (group === "sap") sap[name] = oneWord(shown);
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
