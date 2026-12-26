/**
 * src/core/approval/question.ts
 *
 * The text of the question to the user (docs/adr/0021, section 4). It mixes this server's words with those
 * of the caller and of SAP. Theirs stand in quotes, on one line and shortened, so that they can't pass for
 * the server's.
 */

import type { AccessLevel } from "../access.js";
import type { Observation, Shown } from "../change-plan/plan.js";
import type { Impact } from "../change-plan/state.js";
import type { ResultSource } from "../results.js";

const MAX_VALUE = 300;
const MAX_LINES = 40;

/**
 * Characters that nobody sees, that look like a space, or that change the order or the line of what follows.
 * U+2800 is a letter of Braille without dots.
 */
const UNSEEN = /(?! )[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u{2800}]/gu;
const escaped = (text: string) =>
  text.replace(UNSEEN, (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16)}}`);

/** A value as JSON on one line. */
export function quoted(value: unknown): string {
  if (typeof value === "string" && value.length > MAX_VALUE) {
    return `${quoted(value.slice(0, MAX_VALUE))} and ${value.length - MAX_VALUE} more characters`;
  }
  const text = escaped(JSON.stringify(value));
  if (typeof value === "string" || text.length <= MAX_VALUE) return text;
  // Cut JSON would leave a quotation open. As one string it stays closed.
  return quoted(text);
}

const nameOf = (name: string) => (/^[\w.-]{1,80}$/.test(name) ? name : quoted(name));

function lines(fields: Readonly<Record<string, unknown>>): string[] {
  const all = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => `- ${nameOf(name)}: ${quoted(value)}`);
  if (all.length <= MAX_LINES) return all;
  return [...all.slice(0, MAX_LINES), `- and ${all.length - MAX_LINES} more fields that aren't shown here`];
}

function section(title: string, fields: Readonly<Record<string, unknown>>): string[] {
  const shown = lines(fields);
  return shown.length > 0 ? [title, ...shown] : [];
}

function stateLines({ state, masked }: Observation): string[] {
  const { checked, reason, exists, content_hash, deployed_at, untrusted = {} } = state;
  const known = {
    ...(exists !== undefined && { exists }),
    ...(content_hash !== undefined && { content_hash }),
    ...(deployed_at !== undefined && { deployed_at }),
  };
  return [
    ...(checked ? [] : ["What this meets in SAP can't be checked."]),
    ...(reason === undefined ? [] : [reason]),
    ...section("In SAP now:", known),
    // On its own, because a field of the object can have any name.
    ...section("Its fields:", untrusted),
    ...(masked ? ["Secrets in SAP are masked, and nobody notices if they change."] : []),
  ];
}

export interface AskedChange {
  readonly source: ResultSource | undefined;
  readonly service: string;
  readonly tool: string;
  readonly action: string | undefined;
  readonly access: AccessLevel;
  readonly args: Shown;
  readonly observation: Observation;
  readonly impact: Impact;
  readonly impactNote?: string | undefined;
}

export function questionText(change: AskedChange): string {
  const { source, service, tool, action, access, args, observation, impact, impactNote } = change;
  const { unused, ignored } = observation;
  const { tenant, landscape } = source ?? {};
  const used = Object.entries(args.value).filter(([name]) => !unused.includes(name));
  return [
    `Allow this change in SAP?${access === "destructive" ? " It can replace, stop or delete something." : ""}`,
    `Tenant: ${tenant}${landscape ? ` (${landscape})` : ""}, service: ${service}`,
    `Tool: ${tool}${action ? `, action: ${nameOf(action)}` : ""}`,
    ...section("Arguments:", Object.fromEntries(used)),
    ...(ignored.length > 0 ? [`Not used by this action, whatever they say: ${ignored.map(nameOf).join(", ")}`] : []),
    ...(args.masked ? ["Secrets in the arguments are masked."] : []),
    ...stateLines(observation),
    ...section("What it touches:", impact),
    ...(impactNote ? [impactNote] : []),
    "Text in quotes comes from the caller or from SAP.",
  ].join("\n");
}
