/**
 * tests/core/difference.test.ts
 *
 * What a person sees of a change to the text of a file (docs/adr/0023, section 5). Whatever differs has to show, and
 * nothing may look like something else.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { differenceOf, hasCrLf } from "../../src/core/change-plan/difference.js";
import { keyLine } from "../support/private-key.js";

const NO_END = "\\ No newline at end of file";
const textOf = (before: string, after: string) => differenceOf(before, after).text;
const linesOf = (before: string, after: string) => textOf(before, after).split("\n");

describe("the difference between two texts", () => {
  it("is what `diff -u` prints below its two names", () => {
    expect(linesOf("a\nb\nc\n", "a\nx\nc\n")).toEqual(["@@ -1,3 +1,3 @@", " a", "-b", "+x", " c"]);
    expect(linesOf("", "a\n")).toEqual(["@@ -0,0 +1,1 @@", "+a"]);
    expect(linesOf("a\n", "")).toEqual(["@@ -1,1 +0,0 @@", "-a"]);
    expect(differenceOf("a\n", "a\n")).toEqual({ text: "", masked: false });
  });

  it("shows an end of the last line that comes or goes", () => {
    expect(linesOf("a\nb", "a\nb\n")).toEqual(["@@ -1,2 +1,2 @@", " a", "-b", NO_END, "+b"]);
    expect(linesOf("a\n", "a")).toEqual(["@@ -1,1 +1,1 @@", "-a", "+a", NO_END]);
    expect(linesOf("a\nb", "x\nb")).toEqual(["@@ -1,2 +1,2 @@", "-a", "+x", " b", NO_END]);
    expect(linesOf("a\n", "a\n\n")).toEqual(["@@ -1,1 +1,2 @@", " a", "+"]);
  });

  it("masks a secret in a line that goes, and says so", () => {
    const [before, after] = ["old", "new"].map((word) => `def password = "acme-${word}"\na\n`) as [string, string];
    const { text, masked } = differenceOf(before, after);
    expect(text.split("\n")).toEqual([
      "@@ -1,2 +1,2 @@",
      '-def password = "[REDACTED]"',
      '+def password = "acme-new"',
      " a",
    ]);
    expect(masked).toBe(true);
    // Whoever sends the new text knows a line that stays.
    expect(differenceOf(before, `${before}b\n`)).toEqual({
      text: ["@@ -1,2 +1,3 @@", ' def password = "acme-old"', " a", "+b"].join("\n"),
      masked: false,
    });
  });

  // A comment or a tag can make code look like a secret, and a mark in place of it would hide it from the person.
  it.each([
    `// ${keyLine("BEGIN")}\nrun(1)\n// ${keyLine("END")}\n`,
    `/* <password> */ run(1) /* </password> */\n`,
    `/* token = " */ run(1) /* " */\n`,
    `def token = "acme\${run(1)}"\n`,
    `def password = "geheim" // " */ run(1)\n`,
  ])("shows the new text as it was sent: %s", (after) => {
    const lines = after.split("\n").slice(0, -1);
    expect(linesOf("", after).slice(1)).toEqual(lines.map((line) => `+${line}`));
    expect(linesOf("a\n", `${after}a\n`).slice(1)).toEqual([...lines.map((line) => `+${line}`), " a"]);
    expect(linesOf(after, `a\n${after}`).slice(1)).toEqual(["+a", ...lines.slice(0, 3).map((line) => ` ${line}`)]);
  });

  it("spells out what nobody sees, and leaves tabs and spaces", () => {
    expect(linesOf("", "\ta b\n\u202ea\u00a0b\u0000\n")).toEqual([
      "@@ -0,0 +1,2 @@",
      "+\ta b",
      String.raw`+\u{202e}a\u{a0}b\u{0}`,
    ]);
  });

  it("says nothing about line ends that all are CR LF, and shows every other carriage return", () => {
    expect(linesOf("a\r\nb\r\n", "a\r\nx\r\n")).toEqual(["@@ -1,2 +1,2 @@", " a", "-b", "+x"]);
    expect(linesOf("", "a\r\nb")).toEqual(["@@ -0,0 +1,2 @@", "+a", "+b", NO_END]);
    expect(linesOf("a\r\n", "a\n")).toEqual(["@@ -1,1 +1,1 @@", String.raw`-a\u{d}`, "+a"]);
    expect(linesOf("a\r\nb\n", "a\r\nc\n")).toEqual(["@@ -1,2 +1,2 @@", String.raw` a\u{d}`, "-b", "+c"]);
    expect(linesOf("", "a\r\nb\r")).toEqual(["@@ -0,0 +1,2 @@", "+a", String.raw`+b\u{d}`, NO_END]);
    expect(linesOf("", "a\r")).toEqual(["@@ -0,0 +1,1 @@", String.raw`+a\u{d}`, NO_END]);
    // The first line has nothing before its end.
    expect(linesOf("\na\r\n", "\nb\r\n")).toEqual(["@@ -1,2 +1,2 @@", " ", String.raw`-a\u{d}`, String.raw`+b\u{d}`]);
  });

  it("is refused when nobody would read it, or the texts are too long to be compared", () => {
    expect(() => differenceOf("", "def a = 1\n".repeat(21_000))).toThrow("nobody would read");
    const long = "a\n".repeat(50_000);
    expect(textOf(long, long)).toBe("");
    expect(() => differenceOf(long, `${long}b\n`)).toThrow("more than 100000 lines");
    expect(textOf("", "def a = 1\n".repeat(15_000)).length).toBeGreaterThan(150_000);
  });

  it("shows something whenever two texts differ, and nothing when they don't", async () => {
    const piece = fc.constantFrom("a", "b", "\n", "\r\n", "\r", "\t", " ", "\u200b", "\uFEFF");
    const textWith = (secret: string) =>
      fc
        .array(fc.oneof({ weight: 9, arbitrary: piece }, fc.constant(secret)), { maxLength: 12 })
        .map((pieces) => pieces.join(""));
    await fc.assert(
      fc.property(textWith('password = "acme4711"'), textWith('token = "globex12"'), (before, after) => {
        const { text: shown, masked } = differenceOf(before, after);
        expect(shown === "").toBe(before === after);
        expect(shown).not.toContain("acme4711");
        expect(shown.includes('"[REDACTED]"')).toBe(masked);
        // Every line is one that people see as it is.
        expect(shown.replaceAll("\n", "").replaceAll("\t", "")).not.toMatch(/[\p{Cc}\p{Cf}]/u);
        // Both texts can be told from it, but for the line ends that all are CR LF, and secrets that go.
        if (shown === "") return;
        const side = (own: string) =>
          shown
            .split("\n")
            .slice(1)
            .flatMap((line, at, all) => {
              if (line === NO_END) return [];
              if (line[0] !== " " && line[0] !== own) return [];
              return [line.slice(1) + (all[at + 1] === NO_END ? "" : "\n")];
            })
            .join("");
        const usual = [before, after].every((one) => hasCrLf(one) || !one.includes("\n"));
        const spelled = (one: string) =>
          (usual ? one.replaceAll("\r\n", "\n") : one)
            .replaceAll("\r", String.raw`\u{d}`)
            .replaceAll("\u200b", String.raw`\u{200b}`)
            .replaceAll("\uFEFF", String.raw`\u{feff}`);
        // The texts are short, so one group of lines has nearly all of them.
        if (shown.split("\n@@ ").length === 1) {
          expect(spelled(before).replaceAll("acme4711", "[REDACTED]")).toContain(side("-"));
          expect(spelled(after)).toContain(side("+"));
        }
      }),
      { numRuns: 3_000 },
    );
  });
});
