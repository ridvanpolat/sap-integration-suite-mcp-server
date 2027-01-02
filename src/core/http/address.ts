/**
 * src/core/http/address.ts
 *
 * What an address of SAP names. Two rules go by it: which answers are payloads (docs/adr/0013), and which values are
 * secrets (docs/adr/0008). So it has to mean the same to this server and to SAP's.
 */

/** A key in brackets. A quote inside one of its texts is written twice, and then it looks like two texts. */
const KEY = /\((?:'[^']*'|[^()'])*\)/g;

/**
 * What no part of an address can have, not in its key either, however often it is escaped. No character starts with the
 * bytes C0 and C1, but some old servers read a slash or a dot there.
 */
const SEPARATOR = /[/\\]|%(?:25)*(?:2f|5c|c[01])/i;

/** What a name can't have. Some servers end it at a `;`, also in `..;`, and some take a decoded address for a new one. */
// eslint-disable-next-line no-control-regex
const NOT_IN_A_NAME = /[(;%?#\u0000-\u001f\u007f]/;

/** A key needs a name in front of it, and a word of OData such as `$value` stands alone. */
const MISPLACED = /^(?:\(|\$(?!\w+$)|[^(]+\$value)/i;

/** What is no escape stays as it is. SAP's names have ASCII letters only, so bytes will do for characters. */
const decoded = (part: string) =>
  part.replace(/%(?!c[01])([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

const decodedOnce = (text: string) =>
  text.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));

/** A query without its escapes, also where one server behind another decodes it again: `%50` and `%2550` are a `P`. */
export const unescaped = (query: string): string => decodedOnce(decodedOnce(query));

/** What stands between the slashes of a path or a URL, without the host, the query and spaces at its ends. */
const partsOf = (address: string): string[] =>
  address
    .replace(/^https?:\/\/[^/?#]*/i, "")
    .replace(/[?#][^]*/, "")
    .split("/")
    .map((part) => decoded(part).trim())
    .filter((part) => part !== "");

const isClearPart = (part: string) =>
  !SEPARATOR.test(part) && !MISPLACED.test(part) && !NOT_IN_A_NAME.test(part.replace(KEY, ""));

const isValue = (part: string) => part.toLowerCase() === "$value";

/**
 * True when every server reads the same names in an address. A bracket that is still open at the next slash isn't clear
 * either: what follows can belong to the key, or be a part of its own. Nothing follows a `$value`.
 */
export function isClear(address: string): boolean {
  const parts = partsOf(address);
  return parts.every(isClearPart) && !parts.slice(0, -1).some(isValue);
}

/**
 * The names in a path or a URL, in their order and without their keys. A key that is a part of its own, as in
 * `RuntimeParameters/PROXY`, counts as a name.
 */
export const namesIn = (address: string): string[] =>
  partsOf(address)
    .map((part) => part.replace(/[(;][^]*/, "").trim())
    .filter((name) => name !== "");

/** True for the value of one field, such as `…/Value/$value`. Behind a key, `$value` is the content of an entry. */
export function isFieldValue(address: string): boolean {
  const [owner = "", last = ""] = partsOf(address).slice(-2);
  return isValue(last) && !/\([^)]/.test(owner);
}
