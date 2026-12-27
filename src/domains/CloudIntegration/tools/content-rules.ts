/**
 * src/domains/CloudIntegration/tools/content-rules.ts
 *
 * What can be written into an artifact (docs/adr/0023, section 3): text of the types that SAP calls resources, that
 * says what it shows, and that isn't a masked copy of the original.
 */

import { maskCode } from "../../../core/code-secrets.js";
import { hasCrLf } from "../../../core/change-plan/difference.js";
import { ToolInputError } from "../../../core/errors.js";
import { REDACTED } from "../../../core/redaction.js";
import { codePointOf, UNSEEN } from "../../../core/unseen.js";
import type { ZipFile } from "../../../core/zip.js";
import { hiddenBecause, MAX_TEXT_BYTES, textOf, type ArtifactType } from "./artifact-files.js";
import { describeParameter } from "./flow-content.js";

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
  const ending = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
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

/** What `linesOf` of the reading tool leaves in place of the end of a line. */
const CUT = /… \[truncated \d+ characters\]/g;
const MARKED: ReadonlyArray<readonly [mark: RegExp, problem: string]> = [
  [
    new RegExp(REDACTED.replace(/[[\]]/g, "\\$&"), "g"),
    `The text has ${REDACTED} in it, this server's mark for a secret that it has masked. Written back, the secret would be lost. Leave the file as it is, or have a person move the secret into SAP's security material first.`,
  ],
  [CUT, "The text has the mark of a line that was too long to be shown, so it isn't the whole file."],
];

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

const countOf = (pattern: RegExp, text: string) => [...text.matchAll(pattern)].length;

export interface NewText {
  readonly content: Buffer;
  readonly text: string;
  readonly notes: readonly string[];
}

/** The text as it goes to SAP. `before` is the file that it replaces, `isMarked` whether that has a byte order mark. */
export function checkedText(sent: string, before = "", isMarked = false): NewText {
  if (Buffer.byteLength(sent) > MAX_TEXT_BYTES) {
    throw new ToolInputError(`content takes up to ${MAX_TEXT_BYTES} bytes.`);
  }
  for (const [mark, problem] of MARKED) {
    if (countOf(mark, sent) > countOf(mark, before)) throw new ToolInputError(problem);
  }
  refuseUnseen(sent, before);
  // Whoever reads a file from a result and writes it back mostly loses these, and then every line would differ.
  const keepsCrLf = hasCrLf(before) && !sent.includes("\r");
  const text = keepsCrLf ? sent.replaceAll("\n", "\r\n") : sent;
  const hasNewSecret = maskCode(text).places > maskCode(before).places;
  const notes = [
    ...(keepsCrLf ? ["The lines of this file end with CR LF, so those of the new text do as well."] : []),
    ...(isMarked ? ["The file begins with a mark for its byte order, and so does the new text."] : []),
    ...(hasNewSecret
      ? [
          "The new text has something that looks like a password, a key or a token. SAP has the security material for it.",
        ]
      : []),
  ];
  return { content: Buffer.from((isMarked ? BYTE_ORDER_MARK : "") + text), text, notes };
}

/** Refuses a secret as the value of a parameter: SAP shows it to everybody who can look at the flow. */
export function checkParameter(name: string, value: string): void {
  if (describeParameter({ ParameterKey: name, ParameterValue: value })?.masked) {
    throw new ToolInputError(
      "The name or the value of this parameter speaks of a secret, which doesn't belong in a parameter or in a model's context. A person sets it in SAP.",
    );
  }
  refuseUnseen(value);
}
