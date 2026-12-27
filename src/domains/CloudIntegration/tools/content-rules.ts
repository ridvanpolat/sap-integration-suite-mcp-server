/**
 * src/domains/CloudIntegration/tools/content-rules.ts
 *
 * What can be written into an artifact (docs/adr/0023, section 3): text of the types that SAP calls resources, that
 * says what it shows, and that isn't a masked copy of the original.
 */

import { secretsOf } from "../../../core/code-secrets.js";
import { hasCrLf } from "../../../core/change-plan/difference.js";
import { ToolInputError } from "../../../core/errors.js";
import { REDACTED } from "../../../core/redaction.js";
import { codePointOf, UNSEEN } from "../../../core/unseen.js";
import type { ZipFile } from "../../../core/zip.js";
import { hiddenBecause, LINES_OF_A_PART, MAX_TEXT_BYTES, textOf, type ArtifactType } from "./artifact-files.js";
import { describeParameter, namesSecret, type Parameter } from "./flow-content.js";

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

/** What can have files added, replaced or deleted. SAP has no such operations for the other artifacts. */
export const CHANGEABLE = ["integration_flow", "script_collection"] as const satisfies readonly ArtifactType[];
export type Changeable = (typeof CHANGEABLE)[number];

/** SAP's name for the type of a file, by its ending. */
const TYPES: Readonly<Record<string, string>> = {
  groovy: "groovy",
  gsh: "groovy",
  js: "js",
  xsl: "xslt",
  xslt: "xslt",
  xsd: "xsd",
  wsdl: "wsdl",
  edmx: "edmx",
  mmap: "mmap",
  opmap: "opmap",
};
const SCRIPT_TYPES = new Set(["groovy", "js"]);

const NO_TYPE: Readonly<Record<Changeable, string>> = {
  integration_flow:
    "Only files with these endings can be changed: groovy, gsh, js, xsl, xslt, xsd, wsdl, edmx, mmap, opmap.",
  script_collection: "Only scripts can be changed in a script collection: files that end with groovy, gsh or js.",
};

/** A file as SAP's operations name it. They don't take its folder. */
export interface Resource {
  readonly name: string;
  readonly type: string;
  /** For a schema that belongs to a WSDL file. SAP keeps it in the folder of those. */
  readonly referencedType?: "wsdl" | undefined;
}

function resourceOf(path: string, artifact: Changeable): Resource | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1);
  // Not a name that is nothing but an ending.
  const ending = /[^.]\.([^.]+)$/.exec(name)?.[1]?.toLowerCase() ?? "";
  const type = Object.hasOwn(TYPES, ending) ? TYPES[ending] : undefined;
  if (!type || (artifact === "script_collection" && !SCRIPT_TYPES.has(type))) return undefined;
  const isOfWsdl = type === "xsd" && /(?:^|\/)wsdl\//.test(path);
  return { name, type, referencedType: isOfWsdl ? "wsdl" : undefined };
}

/** The files that SAP's operations would call the same. Two names that differ in a capital letter count as one. */
const sameAs = ({ name, referencedType }: Resource, files: readonly ZipFile[], artifact: Changeable) =>
  files.filter(({ path }) => {
    const other = resourceOf(path, artifact);
    return other?.name.toLowerCase() === name.toLowerCase() && other.referencedType === referencedType;
  });

/** Letters of one alphabet, so that no two names look the same. */
const NEW_NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/;

/** A file that isn't there yet. */
export function newResource(name: string, files: readonly ZipFile[], artifact: Changeable): Resource {
  if (!NEW_NAME.test(name)) {
    throw new ToolInputError(
      'fileName takes up to 100 letters from A to Z, digits, ".", "_" and "-", and no folder: SAP has one for each type.',
    );
  }
  const resource = resourceOf(name, artifact);
  if (!resource) throw new ToolInputError(NO_TYPE[artifact]);
  if (sameAs(resource, files, artifact).length === 0) return resource;
  throw new ToolInputError("The artifact has a file with this name already. replace_resource changes it.");
}

/** A file that is there, with its text. */
export function resourceAt(path: string, files: readonly ZipFile[], artifact: Changeable) {
  const file = files.find((entry) => entry.path === path);
  if (!file) throw new ToolInputError("The artifact has no file with this path. Read the list of its files again.");
  const hidden = hiddenBecause(file);
  if (hidden) throw new ToolInputError(`This file can't be changed here: ${hidden}.`, "NOT_AVAILABLE");
  const resource = resourceOf(path, artifact);
  if (!resource) throw new ToolInputError(NO_TYPE[artifact], "NOT_AVAILABLE");
  if (sameAs(resource, files, artifact).length > 1) {
    const text = "The artifact has several files with this name, and SAP's operations can't tell them apart.";
    throw new ToolInputError(text, "NOT_AVAILABLE");
  }
  const isMarked = file.content.toString("utf8", 0, 3) === BYTE_ORDER_MARK;
  return { resource, isMarked, text: textOf(file.content) ?? "" };
}

// ---------------------------------------------------------------------------
// Texts
// ---------------------------------------------------------------------------

/** A mark that this server leaves in a text, and what is wrong with one that has it. */
type Mark = readonly [mark: string | RegExp, problem: string];

const MARKS_OF_FILES: readonly Mark[] = [
  [
    REDACTED,
    `The text has ${REDACTED} in it, this server's mark for a secret that it has masked. Written back, the secret would be lost. Leave the file as it is, or have a person move the secret into SAP's security material first.`,
  ],
  // What `linesOf` of the reading tool leaves in place of the end of a line.
  [
    /… \[truncated \d+ characters\]/,
    "The text has the mark of a line that was too long to be shown, so it isn't the whole file.",
  ],
];
/** Those of `shown` in flow-model.ts, by which a parameter is described. */
const MARKS_OF_VALUES: readonly Mark[] = [
  [REDACTED, `The value has ${REDACTED} in it, this server's mark for a secret that it has masked.`],
  [/\?…|…@/, "The value has a … where this server has left out a part of an address."],
  ["… [truncated]", "The value ends with this server's mark for a long text, so it isn't the whole one."],
];

/**
 * Refuses a text with a mark of this server. A line that was in the text before can stay, because somebody else has
 * written the same there. That a mark is only as often in the text as before says nothing: one can go and another come.
 */
function refuseMarks(text: string, before: string, marks: readonly Mark[]): void {
  const linesOf = (all: string) => all.split(/\r?\n/);
  const known = new Map<string, number>();
  const isMarked = (line: string, [mark]: Mark) => (typeof mark === "string" ? line.includes(mark) : mark.test(line));
  for (const line of linesOf(before)) {
    if (marks.some((mark) => isMarked(line, mark))) known.set(line, (known.get(line) ?? 0) + 1);
  }
  for (const line of linesOf(text)) {
    const found = marks.find((mark) => isMarked(line, mark));
    if (!found) continue;
    const left = known.get(line) ?? 0;
    if (left === 0) throw new ToolInputError(found[1]);
    known.set(line, left - 1);
  }
}

/** How often each character that nobody sees is in a text, and the first line that has it. Tabs and line ends don't count. */
function unseenIn(text: string) {
  const found = new Map<string, { count: number; readonly line: number }>();
  for (const [index, line] of text.replaceAll("\r\n", "\n").split("\n").entries()) {
    for (const [character] of line.replaceAll("\t", " ").matchAll(UNSEEN)) {
      const entry = found.get(character) ?? { count: 0, line: index + 1 };
      entry.count++;
      found.set(character, entry);
    }
  }
  return found;
}

/** Refuses characters that make a text look like something else. What the file had before can stay. */
export function refuseUnseen(text: string, before = ""): void {
  const known = unseenIn(before);
  for (const [character, { count, line }] of unseenIn(text)) {
    if (count <= (known.get(character)?.count ?? 0)) continue;
    const code = codePointOf(character).toUpperCase().padStart(4, "0");
    throw new ToolInputError(
      `Line ${line} has the character U+${code}, which nobody sees or which looks like a space. Leave it out, or write it as an escape sequence of the language.`,
    );
  }
}

/** Some editors write it at the start of a file. Nobody sees it, and a text that was read doesn't have it. */
const BYTE_ORDER_MARK = "\uFEFF";

const TOO_LONG = `content takes up to ${MAX_TEXT_BYTES} bytes, with the line ends that the file has.`;
const SECRET =
  "The new text has something that looks like a password, a key or a token, and that the file didn't have. SAP has the security material for it.";

const linesIn = (text: string) => text.split("\n").length - (text.endsWith("\n") || text === "" ? 1 : 0);

export interface NewText {
  readonly content: Buffer;
  readonly text: string;
  readonly notes: readonly string[];
}

/** The text as it goes to SAP. `before` is the file that it replaces, `isMarked` whether that has a byte order mark. */
export function checkedText(sent: string, before = "", isMarked = false): NewText {
  if (Buffer.byteLength(sent) > MAX_TEXT_BYTES) throw new ToolInputError(TOO_LONG);
  refuseMarks(sent, before, MARKS_OF_FILES);
  refuseUnseen(sent, before);
  // Whoever reads a file from a result and writes it back mostly loses these, and then every line would differ.
  const keepsCrLf = hasCrLf(before) && !sent.includes("\r");
  const text = keepsCrLf ? sent.replaceAll("\n", "\r\n") : sent;
  const content = Buffer.from((isMarked ? BYTE_ORDER_MARK : "") + text);
  // One that is longer couldn't be read again.
  if (content.length > MAX_TEXT_BYTES) throw new ToolInputError(TOO_LONG);
  const known = secretsOf(before);
  const [had, has] = [linesIn(before), linesIn(text)];
  const notes = [
    ...(keepsCrLf ? ["The lines of this file end with CR LF, so those of the new text do as well."] : []),
    ...(isMarked ? ["The file begins with a mark for its byte order, and so does the new text."] : []),
    // A long file is read in parts, and somebody could write back only one of them.
    ...(had > LINES_OF_A_PART && has < had ? [`The file had ${had} lines, and the new text has ${has}.`] : []),
    ...([...secretsOf(text)].some((secret) => !known.has(secret)) ? [SECRET] : []),
  ];
  return { content, text, notes };
}

/** Refuses a secret as the value of a parameter: SAP shows it to everybody who can look at the flow. */
export function checkParameter(name: string, value: string): void {
  if (describeParameter({ ParameterKey: name, ParameterValue: value })?.masked) {
    const found = namesSecret(name)
      ? "The name of this parameter speaks of a secret"
      : "This value has something in it that this server masks, such as a password or the query of an address";
    throw new ToolInputError(
      `${found}. A secret doesn't belong in a parameter or in a model's context, so a person sets this one in SAP.`,
    );
  }
  refuseUnseen(value);
}

/** Refuses to replace a value that nobody has seen as a whole. What it has to say besides are the notes. */
export function checkNewValue(value: string, before: Parameter, current: string): readonly string[] {
  if (before.masked) {
    throw new ToolInputError(
      "The value that this parameter has now holds something that this server masks, such as a password or the query of an address. It would be lost, so a person changes the parameter in SAP.",
      "NOT_AVAILABLE",
    );
  }
  refuseMarks(value, current, MARKS_OF_VALUES);
  return before.value === current
    ? []
    : [`The value had ${current.length} characters, more than this server shows. The new one has ${value.length}.`];
}
