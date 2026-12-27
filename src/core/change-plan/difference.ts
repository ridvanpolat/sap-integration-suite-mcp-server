/**
 * src/core/change-plan/difference.ts
 *
 * What a change does to the text of a file, line by line, for the person who approves it (docs/adr/0023, section 5).
 * Secrets in the text are masked, and characters that nobody sees are spelled out.
 */

import { maskCode } from "../code-secrets.js";
import { ToolInputError } from "../errors.js";
import { lineDiff } from "../line-diff.js";
import { spelledOut } from "../unseen.js";

/** Nobody reads more. */
const MAX_BYTES = 200_000;
/** Of both texts. To compare more would keep the server busy for so long that its probes fail. */
const MAX_LINES = 100_000;

const NOT_HERE = "This change can't be planned or approved here:";
const TOO_MUCH = `${NOT_HERE} what it does to the file is more than ${MAX_BYTES} bytes, which nobody would read.`;
const TOO_LONG = `${NOT_HERE} the file before and after has more than ${MAX_LINES} lines, too many to compare them.`;

/** Whether every line ends with CR LF. */
export const hasCrLf = (text: string): boolean => text.includes("\r\n") && !/(?:^|[^\r])\n/.test(text);

/** As `diff -u` says it. Without it nobody could tell why the last line goes and comes again. */
const NO_END = "\n\\ No newline at end of file";

/** The lines of a text. The last one says so if nothing ends it, because to add the end is a change. */
function linesOf(text: string): string[] {
  const lines = text.split("\n");
  const last = lines.pop();
  return last ? [...lines, last + NO_END] : lines;
}

/** A line as people should see it. A tab stays, because nearly every script has some. */
const visible = (line: string) => line.split("\t").map(spelledOut).join("\t");

/** The differences in the form of `diff -u`. Refuses one that is too long to read. */
export function differenceOf(before: string, after: string): string {
  const texts = [before, after];
  // Where all lines of both end with CR LF, it says nothing about the change.
  const isUsual = texts.every((text) => hasCrLf(text) || !text.includes("\n"));
  const [old = [], now = []] = texts.map(linesOf);
  if (old.length + now.length > MAX_LINES) throw new ToolInputError(TOO_LONG);
  // Masking keeps the number of lines. The lines are compared as they are, so a change of a secret shows.
  const [oldShown = [], newShown = []] = texts.map((text) => linesOf(maskCode(text).text));
  const shown = lineDiff(old, now, (kind, at) => {
    const [line = "", ...noEnd] = ((kind === "+" ? newShown : oldShown)[at] ?? "").split("\n");
    const isWhole = noEnd.length === 0;
    return [visible(isUsual && isWhole ? line.replace(/\r$/, "") : line), ...noEnd].join("\n");
  }).join("\n");
  if (Buffer.byteLength(shown) > MAX_BYTES) throw new ToolInputError(TOO_MUCH);
  return shown;
}
