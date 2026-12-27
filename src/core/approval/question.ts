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
import { spelledOut } from "../unseen.js";

const MAX_VALUE = 300;
const MAX_LINES = 40;

/** A value as JSON on one line. */
export function quoted(value: unknown): string {
  if (typeof value === "string" && value.length > MAX_VALUE) {
    return `${quoted(value.slice(0, MAX_VALUE))} and ${value.length - MAX_VALUE} more characters`;
  }
  const text = spelledOut(JSON.stringify(value));
  if (typeof value === "string" || text.length <= MAX_VALUE) return text;
  // Cut JSON would leave a quotation open. As one string it stays closed.
  return quoted(text);
}

type Fields = Readonly<Record<string, unknown>>;

/** A name that this server or a tool of it has given. */
const ownName = (name: string) => (/^[\w.-]{1,80}$/.test(name) ? name : quoted(name));

const andMore = (left: number, what: string) => (left > 0 ? [`- and ${left} more ${what} that aren't shown here`] : []);

function section(title: string, fields: Fields, nameOf = ownName): string[] {
  const all = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (all.length === 0) return [];
  const shown = all.slice(0, MAX_LINES).map(([name, value]) => `- ${nameOf(name)}: ${quoted(value)}`);
  return [title, ...shown, ...andMore(all.length - shown.length, "fields")];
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

function detailLines({ difference, not_deployed_yet: files, guidelines }: Details): string[] {
  const lines = difference?.split("\n") ?? [];
  const { status = "unknown", checked_at: checkedAt = "at an unknown time" } = guidelines ?? {};
  return [
    ...(lines.length > 0 ? ['What it does to the file ("-" goes, "+" is new):'] : []),
    ...lines.slice(0, MAX_LINES).map((line) => quoted(line)),
    ...andMore(lines.length - MAX_LINES, "lines"),
    ...(files
      ? [
          // A flow can be changed and deployed without a new number, and SAP names what runs by its number only.
          "These files differ from the saved version with the number of the one that runs, and others could too:",
          ...files.slice(0, MAX_LINES).map(({ change, path }) => `- ${change}: ${quoted(path)}`),
          ...andMore(files.length - MAX_LINES, "files"),
        ]
      : []),
    ...(guidelines
      ? [
          `Last check of this version against SAP's design guidelines: ${quoted(status)}, ${checkedAt}. The artifact can have changed since then without a new number.`,
        ]
      : []),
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
    ...detailLines(details),
    ...stateLines(observation),
    ...section("What it touches:", impact),
    ...notes,
    "Only text in quotes can come from the caller or from SAP.",
  ].join("\n");
}
