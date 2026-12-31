/**
 * src/core/approval/question.ts
 *
 * The text of the question to the user (docs/adr/0021, section 4). It mixes this server's words with those
 * of the caller and of SAP. Theirs stand in quotes, names of fields as well, on one line and shortened, so that
 * they can't pass for the server's.
 */

import type { AccessLevel } from "../access.js";
import type { ForPeople, Observation, ShownCall } from "../change-plan/plan.js";
import type { ShownRequest } from "../change-plan/shown.js";
import type { Details } from "../change-plan/state.js";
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

type Fields = Readonly<Record<string, unknown>>;

/** A name that this server or a tool of it has given. */
const ownName = (name: string) => (/^[\w.-]{1,80}$/.test(name) ? name : quoted(name));

function section(title: string, fields: Fields, nameOf = ownName): string[] {
  const all = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (all.length === 0) return [];
  const shown = all.slice(0, MAX_LINES).map(([name, value]) => `- ${nameOf(name)}: ${quoted(value)}`);
  const left = all.length - shown.length;
  return [title, ...shown, ...(left > 0 ? [`- and ${left} more fields that aren't shown here`] : [])];
}

/** Fields that can have any name, such as one that reads like a sentence. */
const foreign = (title: string, fields: Fields) => section(title, fields, quoted);

/** What the tool sends, with all that it adds by itself. */
function requestLines({ method, path, query = {}, headers = {}, body }: ShownRequest): string[] {
  const isObject = typeof body === "object" && body !== null && !Array.isArray(body);
  const title = "With this content:";
  return [
    `This goes to SAP: ${method} ${quoted(path)}`,
    ...foreign("With this query:", query),
    ...foreign("With these headers:", headers),
    ...(isObject ? foreign(title, { ...body }) : section(title, { content: body })),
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
    ...foreign("Its fields:", untrusted),
    ...(masked ? ["Secrets in SAP are masked, and nobody notices if they change."] : []),
  ];
}

/** What a person should see besides. SAP's word for the result is text of others. */
function detailLines({ guidelines }: Details): string[] {
  if (!guidelines) return [];
  const { status = "unknown", checked_at: checkedAt = "at an unknown time" } = guidelines;
  return [
    `Last check of this version against SAP's design guidelines: ${quoted(status)}, ${checkedAt}. The artifact can have changed since then without a new number.`,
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
  readonly forPeople: ForPeople;
}

export function questionText(change: AskedChange): string {
  const { source, service, tool, action, access, shown, observation } = change;
  const { impact, details, notes } = change.forPeople;
  const { args, ignored, request, masked } = shown;
  const { tenant, landscape } = source ?? {};
  return [
    `Allow this change in SAP?${access === "destructive" ? " It can replace, stop or delete something." : ""}`,
    `Tenant: ${tenant}${landscape ? ` (${landscape})` : ""}, service: ${service}`,
    `Tool: ${tool}${action ? `, action: ${ownName(action)}` : ""}`,
    ...section("Arguments:", args),
    ...(ignored.length > 0 ? [`Not used by this action, whatever they say: ${ignored.map(ownName).join(", ")}`] : []),
    ...requestLines(request),
    ...(observation.note ? [observation.note] : []),
    ...(masked ? ["Secrets are masked."] : []),
    ...stateLines(observation),
    ...detailLines(details),
    ...section("What it touches:", impact),
    ...notes,
    "Only text in quotes can come from the caller or from SAP.",
  ].join("\n");
}
