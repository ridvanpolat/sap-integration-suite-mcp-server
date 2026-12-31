/**
 * src/core/base64.ts
 *
 * Files that a caller hands over as a text in base64.
 */

/** The signs that fill up the last group. There are two at most, and `=+$` would try each of a million. */
const PADDING = /={1,2}$/;

/** The file in the text, in either alphabet and with or without line breaks. Node would skip whatever else is in it. */
export function fileIn(base64: string): Buffer | undefined {
  const text = base64.replace(/\s/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(PADDING, "");
  const file = Buffer.from(text, "base64");
  return file.toString("base64").replace(PADDING, "") === text ? file : undefined;
}

/** A file in a JSON body: sent as the text that the caller wrote, and shown by its size and hash (docs/adr/0021). */
export class FileText {
  constructor(
    private readonly text: string,
    readonly content: Uint8Array,
  ) {}

  toJSON(): string {
    return this.text;
  }
}
