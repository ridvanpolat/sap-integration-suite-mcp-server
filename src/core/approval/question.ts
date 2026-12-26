/**
 * src/core/approval/question.ts
 *
 * The text of the question to the user (docs/adr/0021, section 4). It mixes this server's words with those
 * of the caller and of SAP. Theirs stand in quotes, on one line and shortened, so that they can't pass for
 * the server's.
 */

import type { AccessLevel } from "../access.js";
import type { Observation, ShownCall } from "../change-plan/plan.js";
import type { ShownRequest } from "../change-plan/shown.js";
import type { Impact } from "../change-plan/state.js";
import type { ResultSource } from "../results.js";

const MAX_VALUE = 300;
const MAX_LINES = 40;

/**
 * Characters that nobody sees, that look like a space, or that change the order or the line of what follows.
 * The numbers are letters and symbols that are blank by design: of Khitan, Braille, music and hieroglyphs.
 */
const UNSEEN =
  /(?! )[\u{16FE4}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}\p{Default_Ignorable_Code_Point}\u{2800}\u{1D159}\u{13441}\u{13442}]/gu;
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

/** What the tool sends, with all that it adds by itself. */
function requestLines({ method, path, query = {}, headers = {}, body }: ShownRequest): string[] {
  const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
  return [
    `This goes to SAP: ${method} ${quoted(path)}`,
    ...section("With this query:", query),
    ...section("With these headers:", headers),
    ...section("With this content:", isObject ? { ...body } : { content: body }),
  ];
}

function stateLines({ state, masked }: Observation): string[] {
  const { checked, reason, object, exists, content_hash, deployed_at, untrusted = {} } = state;
  const known = {
    ...(exists !== undefined && { exists }),
    ...(content_hash !== undefined && { content_hash }),
    ...(deployed_at !== undefined && { deployed_at }),
  };
  return [
    ...(checked ? [] : ["What this meets in SAP can't be checked."]),
    ...(reason === undefined ? [] : [reason]),
    ...section(object ? `In SAP now, ${object}:` : "In SAP now:", known),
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
  readonly shown: ShownCall;
  readonly observation: Observation;
  readonly impact: Impact;
  readonly impactNote?: string | undefined;
}

export function questionText(change: AskedChange): string {
  const { source, service, tool, action, access, shown, observation, impact, impactNote } = change;
  const { args, ignored, request, masked } = shown;
  const { tenant, landscape } = source ?? {};
  return [
    `Allow this change in SAP?${access === "destructive" ? " It can replace, stop or delete something." : ""}`,
    `Tenant: ${tenant}${landscape ? ` (${landscape})` : ""}, service: ${service}`,
    `Tool: ${tool}${action ? `, action: ${nameOf(action)}` : ""}`,
    ...section("Arguments:", args),
    ...(ignored.length > 0 ? [`Not used by this action, whatever they say: ${ignored.map(nameOf).join(", ")}`] : []),
    ...requestLines(request),
    ...(observation.note ? [observation.note] : []),
    ...(masked ? ["Secrets are masked."] : []),
    ...stateLines(observation),
    ...section("What it touches:", impact),
    ...(impactNote ? [impactNote] : []),
    "Text in quotes comes from the caller or from SAP.",
  ].join("\n");
}
