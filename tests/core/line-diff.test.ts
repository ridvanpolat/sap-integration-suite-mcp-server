/**
 * tests/core/line-diff.test.ts
 *
 * The lines that differ between two texts (docs/adr/0023, section 5). A person approves a change by them, so together
 * with the old text they have to give the new one, whatever the texts are.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { lineDiff } from "../../src/core/line-diff.js";

const HEAD = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@$/;

/** What `patch` does with the result: the new text. Fails when a line or a number doesn't fit the old one. */
function patched(before: readonly string[], diff: readonly string[]): string[] {
  const out: string[] = [];
  let at = 0;
  let expected: readonly [number, number] = [0, 0];
  let counted: [number, number] = [0, 0];
  for (const line of diff) {
    const head = HEAD.exec(line);
    if (head) {
      expect(counted).toEqual(expected);
      const [oldFrom = 0, oldCount = 0, newFrom = 0, newCount = 0] = head.slice(1).map(Number);
      // A group without lines names the line before it.
      const [start, newStart] = [oldCount === 0 ? oldFrom : oldFrom - 1, newCount === 0 ? newFrom : newFrom - 1];
      out.push(...before.slice(at, start));
      at = start;
      expect(out).toHaveLength(newStart);
      [expected, counted] = [
        [oldCount, newCount],
        [0, 0],
      ];
      continue;
    }
    const [kind, text] = [line[0], line.slice(1)];
    if (kind !== "+") {
      expect(text).toBe(before[at]);
      at++;
      counted[0]++;
    }
    if (kind !== "-") {
      out.push(text);
      counted[1]++;
    }
  }
  expect(counted).toEqual(expected);
  return [...out, ...before.slice(at)];
}

const changesIn = (diff: readonly string[]) => diff.filter((line) => /^[-+]/.test(line)).length;

/** The number of lines that no shorter difference can avoid, from the longest common subsequence. */
function fewestChanges(before: readonly string[], after: readonly string[]): number {
  let row = new Array<number>(after.length + 1).fill(0);
  for (const line of before) {
    const next = [0];
    for (const [index, other] of after.entries()) {
      next.push(line === other ? (row[index] ?? 0) + 1 : Math.max(row[index + 1] ?? 0, next[index] ?? 0));
    }
    row = next;
  }
  return before.length + after.length - 2 * (row.at(-1) ?? 0);
}

const lines = (text: string) => text.split(" ").filter((line) => line !== "");

describe("the lines that differ", () => {
  it("are shown with three lines around them, and with where they are", () => {
    const before = lines("a b c d e f g h i j k l m n");
    const after = lines("a b c d E f g h i j k l m n o");
    expect(lineDiff(before, after)).toEqual([
      "@@ -2,7 +2,7 @@",
      ...[" b", " c", " d", "-e", "+E", " f", " g", " h"],
      "@@ -12,3 +12,4 @@",
      ...[" l", " m", " n", "+o"],
    ]);
  });

  it("stand together when they are close, those that go first", () => {
    expect(lineDiff(lines("a b c"), lines("x y c"))).toEqual(["@@ -1,3 +1,3 @@", "-a", "-b", "+x", "+y", " c"]);
    const [before, after] = [lines("1 a b c d e f 2"), lines("a b c d e f")];
    expect(lineDiff(before, after)).toEqual(["@@ -1,8 +1,6 @@", "-1", ..." a b c d e f".split(/(?= )/), "-2"]);
  });

  it("are none in equal texts, and all in a new one", () => {
    expect(lineDiff(lines("a b"), lines("a b"))).toEqual([]);
    expect(lineDiff([], [])).toEqual([]);
    expect(lineDiff([], ["a", "b"])).toEqual(["@@ -0,0 +1,2 @@", "+a", "+b"]);
    expect(lineDiff(["a"], [])).toEqual(["@@ -1,1 +0,0 @@", "-a"]);
  });

  it("can be shown in another form, by which text they are from", () => {
    const show = (kind: string, at: number) => `${kind === "+" ? "new" : "old"}${at}`;
    expect(lineDiff(["a", "b"], ["a", "c"], show)).toEqual(["@@ -1,2 +1,2 @@", " old0", "-old1", "+new1"]);
  });
});

describe("for any two texts", () => {
  const text = fc.array(fc.constantFrom("a", "b", "c", "", "}"), { maxLength: 40 });

  it("the old text and the differences give the new one, with as few lines as possible", () =>
    fc.assert(
      fc.property(text, text, (before, after) => {
        const diff = lineDiff(before, after);
        expect(patched(before, diff)).toEqual(after);
        expect(changesIn(diff)).toBe(fewestChanges(before, after));
        // What goes stands before what is new, as in every review.
        expect(diff.some((line, at) => line.startsWith("+") && diff[at + 1]?.startsWith("-"))).toBe(false);
      }),
      { numRuns: 2_000 },
    ));

  it("an edit of a long text shows only what was edited", () => {
    const before = Array.from({ length: 20_000 }, (_, n) => `line ${n % 500}`);
    const after = before.flatMap((line, n) => (n % 100 === 7 ? [] : n % 100 === 50 ? [line, "new"] : [line]));
    const diff = lineDiff(before, after);
    expect(patched(before, diff)).toEqual(after);
    expect(changesIn(diff)).toBe(400);
  });
});

describe("beyond the limit", () => {
  it.each([
    ["nothing in common", (n: number) => `old ${n}`, (n: number) => `new ${n}`],
    ["lines that repeat in another order", (n: number) => `${n % 2}`, (n: number) => `${(n * 7) % 3}`],
    ["one line all over", () => "x", (n: number) => (n % 3 === 0 ? "y" : "x")],
  ])("the rest counts as replaced, in time: %s", (_what, old, now) => {
    const [before, after] = [old, now].map((line) => Array.from({ length: 200_000 }, (_, n) => line(n))) as [
      string[],
      string[],
    ];
    const started = performance.now();
    const diff = lineDiff(before, after);
    expect(performance.now() - started).toBeLessThan(5_000);
    // Without the numbers in front of each group: too many for a test that compares each line.
    const goes = diff.filter((line) => /^[- ]/.test(line)).map((line) => line.slice(1));
    const comes = diff.filter((line) => /^[+ ]/.test(line)).map((line) => line.slice(1));
    expect(goes.join("\n")).toBe(before.slice(before.length - goes.length).join("\n"));
    expect(comes.join("\n")).toBe(after.slice(after.length - comes.length).join("\n"));
  });
});
