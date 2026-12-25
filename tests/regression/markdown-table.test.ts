/**
 * tests/regression/markdown-table.test.ts
 *
 * Text placed in a generated Markdown table must stay in its cell and read back unchanged. Escaping
 * only the pipe turns `\|` into an escaped backslash followed by a pipe that ends the cell.
 */

import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { escapeTableCell } from "../../scripts/markdown.js";

/** Splits a table row as GitHub does: a backslash escapes the character after it. */
function cells(row: string): string[] {
  const complete: string[] = [];
  let cell = "";
  for (let i = 0; i < row.length; i++) {
    const escaped = row[i] === "\\" && i + 1 < row.length;
    if (!escaped && row[i] === "|") {
      complete.push(cell);
      cell = "";
    } else {
      cell += row.charAt(escaped ? ++i : i);
    }
  }
  return [...complete, cell];
}

describe("escapeTableCell", () => {
  it.each([
    ["a|b", "a\\|b"],
    ["a\\b", "a\\\\b"],
    ["a\\|b", "a\\\\\\|b"],
    ["two\nlines", "two lines"],
    ["two\r\nlines", "two lines"],
  ])("escapes %j", (text, expected) => {
    expect(escapeTableCell(text)).toBe(expected);
  });

  it("keeps any text in one cell that reads back unchanged, apart from line breaks", async () => {
    const text = fc.string({ unit: fc.constantFrom("\\", "|", "\n", "\r", "`", " ", "a") });
    await fc.assert(
      fc.property(text, (value) => {
        expect(cells(escapeTableCell(value))).toEqual([value.replace(/\r\n?|\n/g, " ")]);
      }),
      { numRuns: 1000, seed: 20261201 },
    );
  });
});
