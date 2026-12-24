/**
 * src/core/canonical-json.ts
 *
 * JSON in the canonical form of RFC 8785: members sorted by their UTF-16 code units, no white space, and
 * numbers and text as ECMAScript writes them. Two programs that hash the same data get the same value.
 */

import { createHash } from "node:crypto";

/** The value has no canonical form. The message never repeats it. */
export class NotCanonicalError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "NotCanonicalError";
  }
}

/** Far more levels than a tool's arguments have, and few enough for the stack. */
const MAX_DEPTH = 500;

/** Half of a surrogate pair. RFC 8785 has no form for text that isn't valid Unicode. */
const LONE_SURROGATE = /\p{Surrogate}/u;

function canonicalText(value: string): string {
  if (LONE_SURROGATE.test(value)) throw new NotCanonicalError("text that isn't valid Unicode");
  return JSON.stringify(value);
}

/** The canonical form of a JSON value. A member that is `undefined` doesn't exist, as in `JSON.stringify`. */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > MAX_DEPTH) throw new NotCanonicalError(`more than ${MAX_DEPTH} levels`);
  if (typeof value === "string") return canonicalText(value);
  if (value === null || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item ?? null, depth + 1)).join(",")}]`;
  if (typeof value !== "object") throw new NotCanonicalError("a value that JSON doesn't have");
  const members = Object.entries(value).filter(([, member]) => member !== undefined);
  // The default order of `sort` compares UTF-16 code units, as the RFC asks for.
  const byName = new Map<string, unknown>(members);
  const names = [...byName.keys()].sort();
  return `{${names.map((name) => `${canonicalText(name)}:${canonicalJson(byName.get(name), depth + 1)}`).join(",")}}`;
}

/** SHA-256 of a value's canonical form, in hexadecimal digits. */
export function canonicalDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
