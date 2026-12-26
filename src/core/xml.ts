/**
 * src/core/xml.ts
 *
 * Reads an XML document from an untrusted source into a tree (docs/adr/0019). It refuses every document
 * type declaration, so there are no entities to expand and nothing outside the document to fetch, and it
 * stops at limits on depth and number of elements.
 *
 * Names are given without their prefix. What a reader of data doesn't need (comments, processing
 * instructions) is skipped. Format: https://www.w3.org/TR/xml/
 */

export interface XmlLimits {
  readonly maxDepth: number;
  readonly maxElements: number;
}

export interface XmlElement {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  /** Text directly inside the element, without that of its children. */
  readonly text: string;
}

/** The document isn't well-formed, breaks a limit, or has a document type declaration. */
export class XmlError extends Error {
  override readonly name = "XmlError";
}

interface OpenElement {
  readonly tag: string;
  readonly name: string;
  readonly attributes: Record<string, string>;
  readonly children: XmlElement[];
  text: string;
}

const NAME = /[^\s"'<>/=&!?]+/y;
const SPACE = /\s*/y;
const PREDEFINED: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

const localName = (tag: string) => tag.slice(tag.indexOf(":") + 1);

function characterOf(reference: string): string {
  const code = reference.startsWith("x") ? Number.parseInt(reference.slice(1), 16) : Number(reference);
  const allowed =
    code === 0x9 ||
    code === 0xa ||
    code === 0xd ||
    (code >= 0x20 && code <= 0xd7ff) ||
    (code >= 0xe000 && code <= 0x10ffff);
  if (!allowed) throw new XmlError("a reference to no character");
  return String.fromCodePoint(code);
}

/** Replaces the five entities of XML and character references; every other one needs a declaration. */
function decode(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#(\d{1,7}|x[0-9a-fA-F]{1,6})|([a-z]{2,4}));|&/g, (_all, number?: string, name = "") => {
    if (number) return characterOf(number);
    const character = PREDEFINED[name as string];
    if (character === undefined) throw new XmlError("an entity that isn't declared");
    return character;
  });
}

export function readXml(document: string, { maxDepth, maxElements }: XmlLimits): XmlElement {
  const open: OpenElement[] = [];
  let root: XmlElement | undefined;
  let elements = 0;
  let at = document.startsWith("\uFEFF") ? 1 : 0;

  const after = (end: string, from: number): number => {
    const found = document.indexOf(end, from);
    if (found < 0) throw new XmlError(`no ${end} at the end`);
    return found + end.length;
  };
  const match = (pattern: RegExp): string => {
    pattern.lastIndex = at;
    const found = pattern.exec(document)?.[0] ?? "";
    at += found.length;
    return found;
  };
  const name = (): string => {
    const found = match(NAME);
    if (!found) throw new XmlError("a missing name");
    return found;
  };
  const addText = (text: string): void => {
    const element = open.at(-1);
    if (element) element.text += text;
    else if (text.trim()) throw new XmlError("text outside the document element");
  };
  const close = (): void => {
    const { name: closed, attributes, children, text } = open.pop() as OpenElement;
    const element = { name: closed, attributes, children, text };
    const parent = open.at(-1);
    if (parent) parent.children.push(element);
    else root = element;
  };

  const startElement = (): void => {
    if (root) throw new XmlError("a second document element");
    if (++elements > maxElements) throw new XmlError(`more than ${maxElements} elements`);
    if (open.length >= maxDepth) throw new XmlError(`more than ${maxDepth} levels`);
    const tag = name();
    // Without a prototype, so that an attribute can have any name.
    const attributes = Object.create(null) as Record<string, string>;
    for (;;) {
      const space = match(SPACE);
      const next = document[at];
      if (next === ">" || next === "/") break;
      const attribute = localName(space ? name() : "") || undefined;
      match(SPACE);
      if (!attribute || document[at++] !== "=") throw new XmlError("a damaged attribute");
      match(SPACE);
      const quote = document[at++];
      if (quote !== '"' && quote !== "'") throw new XmlError("a damaged attribute");
      const end = after(quote, at);
      const value = document.slice(at, end - 1);
      if (value.includes("<")) throw new XmlError("a damaged attribute");
      attributes[attribute] = decode(value);
      at = end;
    }
    open.push({ tag, name: localName(tag), attributes, children: [], text: "" });
    if (document[at] === "/") {
      at++;
      close();
    }
    if (document[at++] !== ">") throw new XmlError("a damaged tag");
  };

  while (at < document.length) {
    const next = document.indexOf("<", at);
    const end = next < 0 ? document.length : next;
    addText(decode(document.slice(at, end)));
    if (next < 0) break;
    at = next + 1;
    if (document.startsWith("?", at)) at = after("?>", at);
    else if (document.startsWith("!--", at)) at = after("-->", at + 3);
    else if (document.startsWith("![CDATA[", at)) {
      const from = at + 8;
      at = after("]]>", from);
      if (open.length === 0) throw new XmlError("text outside the document element");
      addText(document.slice(from, at - 3));
    } else if (document.startsWith("!", at)) throw new XmlError("a document type declaration");
    else if (document.startsWith("/", at)) {
      at++;
      if (open.at(-1)?.tag !== name()) throw new XmlError("an end tag that fits no start tag");
      match(SPACE);
      if (document[at++] !== ">") throw new XmlError("a damaged tag");
      close();
    } else startElement();
  }
  if (!root || open.length > 0) throw new XmlError("an incomplete document");
  return root;
}
