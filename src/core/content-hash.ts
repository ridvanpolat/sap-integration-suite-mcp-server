/**
 * src/core/content-hash.ts
 *
 * `content-hash/v1`: identifies the content of an exported artifact, whatever its archive looks like.
 * docs/content-hash.md is the specification, and schemas/content-hash/v1-vectors.json has its test vectors.
 * A change of the result for any input is a new version of the format.
 */

import { createHash } from "node:crypto";
import type { ZipFile } from "./zip.js";

export const CONTENT_HASH = "content-hash/v1";
/** The value of such a hash. */
export const HASH_FORM = /^[0-9a-f]{64}$/;

const PROPERTIES = /\.prop(?:erties)?$/;

/** The line that Java's `Properties.store` writes: `#` and `Date.toString()`. */
const SAVED_AT =
  /^#(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) [0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} [!-~]{1,40} [0-9]{4}\r?\n?$/;

/** The bytes that are hashed. Latin-1 maps every byte to one character and back. */
function hashedContent({ path, content }: ZipFile): Buffer {
  if (!PROPERTIES.test(path)) return content;
  const lines = content.toString("latin1").split(/(?<=\n)/);
  return Buffer.from(lines.filter((line) => !SAVED_AT.test(line)).join(""), "latin1");
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

/** The SHA-256 of one file, as it goes into the hash of the whole: without the line that says when it was saved. */
export const fileHash = (file: ZipFile): string => sha256(hashedContent(file));

/** The hash in hexadecimal digits; undefined when a path has a control character, which could fake a line. */
export function contentHash(files: readonly ZipFile[]): string | undefined {
  // eslint-disable-next-line no-control-regex
  if (files.some(({ path }) => /[\u0000-\u001f\u007f]/.test(path))) return undefined;
  const lines = files
    .map((file) => ({ path: Buffer.from(file.path, "utf8"), hash: fileHash(file) }))
    .sort((a, b) => Buffer.compare(a.path, b.path))
    .map(({ path, hash }) => `${hash}  ${path.toString("utf8")}\n`);
  return sha256(lines.join(""));
}
