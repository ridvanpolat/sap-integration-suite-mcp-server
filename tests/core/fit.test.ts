/**
 * tests/core/fit.test.ts
 *
 * Results above MCP_MAX_RESULT_BYTES (ADR 0016): what is left is valid JSON, no longer than the limit,
 * and lists are cut between two entries.
 */

import { describe, it, expect } from "vitest";
import { fitJson } from "../../src/core/fit.js";

const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const row = (n: number, size = 100) => ({ Id: `P${n}`, Name: "x".repeat(size), Tags: ["a", "b"], Size: n });

/** Numbers that look random and are the same in every run. */
function sequence(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
}

/** A JSON value with lists, objects and texts of any size, with characters that JSON has to escape. */
function anyValue(next: (below: number) => number, depth = 0): unknown {
  switch (next(depth > 4 ? 4 : 7)) {
    case 0:
      return next(1_000_000) / 7;
    case 1:
      return next(2) === 0 ? null : next(2) === 0;
    case 2:
      return ['"quoted"\n', "ä€", "😀", "plain ", "\u0001"][next(5)]!.repeat(next(120));
    case 3:
      return "short";
    case 4:
      return Object.fromEntries(Array.from({ length: next(9) }, (_, i) => [`key ${i}"`, anyValue(next, depth + 1)]));
    default:
      return Array.from({ length: next(12) }, () => anyValue(next, depth + 1));
  }
}

describe("fitJson", () => {
  it("returns a value that fits as it is", () => {
    const value = [row(1), row(2)];
    const fitted = fitJson(value, 10_000, { indent: 2 });
    expect(fitted).toEqual({ value, text: JSON.stringify(value, null, 2), shortened: false });
    expect(fitted.value).toBe(value);
    expect(fitJson(undefined, 100).text).toBe("null");
  });

  it.each([0, 2])("keeps as many whole entries of a list as fit (indentation %i)", (indent) => {
    const list = Array.from({ length: 50 }, (_, i) => row(i));
    const { value, text, shortened } = fitJson(list, 2_000, { indent });
    const kept = value as unknown[];
    expect(shortened).toBe(true);
    expect(JSON.parse(text)).toEqual(list.slice(0, kept.length));
    expect(bytes(text)).toBeLessThanOrEqual(2_000);
    expect(bytes(JSON.stringify(list.slice(0, kept.length + 1), null, indent))).toBeGreaterThan(2_000);
  });

  it("cuts the long list of an object and keeps everything else", () => {
    const result = {
      found: 3,
      items: Array.from({ length: 40 }, (_, i) => row(i)),
      complete: true,
      notes: ["read me"],
    };
    const fitted = fitJson(result, 1_500).value as typeof result;
    expect(fitted).toEqual({ ...result, items: result.items.slice(0, fitted.items.length) });
    expect(fitted.items.length).toBeGreaterThan(5);
    expect(Object.keys(fitted)).toEqual(Object.keys(result));
  });

  it("shares the space between two long lists", () => {
    const rows = Array.from({ length: 40 }, (_, i) => row(i));
    const fitted = fitJson({ a: rows, b: rows }, 3_000).value as { a: unknown[]; b: unknown[] };
    expect(fitted.a.length).toBeGreaterThan(5);
    expect(Math.abs(fitted.a.length - fitted.b.length)).toBeLessThanOrEqual(1);
  });

  it("shortens the texts of an entry only when it doesn't fit alone", () => {
    const { value, text } = fitJson([row(1, 5_000), row(2)], 1_000, { indent: 2 });
    expect(bytes(text)).toBeLessThanOrEqual(1_000);
    expect(value).toHaveLength(1);
    const [first] = value as Array<ReturnType<typeof row>>;
    expect(first).toMatchObject({ Id: "P1", Tags: ["a", "b"], Size: 1 });
    const [, start, missing] = /^(x+)… \[truncated (\d+) characters\]$/.exec(first!.Name)!;
    expect(start!.length + Number(missing)).toBe(5_000);
    expect(start!.length).toBeGreaterThan(700);
  });

  it("shortens a text that is the whole result, and never splits a character", () => {
    for (const text of ["€".repeat(3_000), "😀".repeat(3_000), '"\n'.repeat(3_000)]) {
      const fitted = fitJson(text, 1_024);
      expect(bytes(fitted.text)).toBeLessThanOrEqual(1_024);
      expect(bytes(fitted.text)).toBeGreaterThan(900);
      const kept = (JSON.parse(fitted.text) as string).split("… [truncated")[0]!;
      expect(text.startsWith(kept)).toBe(true);
      // Throws for half of a character.
      expect(() => encodeURIComponent(kept)).not.toThrow();
    }
  });

  it("cuts long texts and lists before it touches a number or a short text", () => {
    const report = {
      counts: { completed: 12, failed: 7, retry: 0, total: 19 },
      window: { from: "2026-01-01T00:00:00Z", to: "2026-01-02T00:00:00Z" },
      status: "FAILED",
      error: "a chain of causes ".repeat(100),
      notes: ["the first note ".repeat(30), "the second note ".repeat(30)],
      name: "acme_orders",
    };
    for (const keepProperties of [false, true]) {
      const { value, text } = fitJson(report, 700, { keepProperties });
      const { error, notes, ...rest } = value as typeof report;
      const { error: _error, notes: _notes, ...expected } = report;
      expect(rest).toEqual(expected);
      expect(error).toMatch(/^a chain of causes .*… \[truncated \d+ characters\]$/);
      expect(notes).toHaveLength(1);
      expect(bytes(text)).toBeLessThanOrEqual(700);
      expect(bytes(text)).toBeGreaterThan(600);
    }
  });

  it("keeps every property of a declared result, even if that takes more than the limit", () => {
    const result = {
      summary: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`figure_${i}`, i])),
      items: Array.from({ length: 5 }, (_, i) => row(i)),
      untrusted: { error: "x".repeat(500) },
    };
    const { value, text } = fitJson(result, 100, { keepProperties: true });
    expect(value).toEqual({
      summary: result.summary,
      items: [],
      untrusted: { error: expect.stringMatching(/^x+… \[truncated \d+ characters\]$/) as string },
    });
    expect(bytes(text)).toBeLessThan(500);
  });

  it("keeps only a mark of long texts when a declared result fits no other way", () => {
    const texts = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`text_${i}`, "x".repeat(500 + i)]));
    const result = { verdict: "failing", failed: 7, at: "2026-01-01T00:00:00.000Z", untrusted: texts };
    const { untrusted: _untrusted, ...figures } = result;
    const fitted = (limit: number) => {
      const { value, text } = fitJson(result, limit, { keepProperties: true });
      const { untrusted, ...rest } = value as typeof result;
      expect(rest).toEqual(figures);
      expect(Object.keys(untrusted)).toEqual(Object.keys(texts));
      return { size: bytes(text), left: Object.values(untrusted) };
    };

    // A few words of each, as long as there is space for them.
    const words = fitted(700);
    expect(words.size).toBeLessThanOrEqual(700);
    for (const text of words.left) expect(text).toMatch(/^x+… \[truncated \d+ characters\]$/);
    // Then only the mark of some, and of all in the end.
    const some = fitted(300);
    expect(some.size).toBeLessThanOrEqual(300);
    expect(some.left).toContain("…");
    for (const text of some.left) expect(text).toMatch(/^(…|x*… \[truncated \d+ characters\])$/);
    const all = fitted(235);
    expect(all.size).toBeLessThanOrEqual(235);
    expect(all.left).toEqual(Object.keys(texts).map(() => "…"));
    // No space even for these: a few words again.
    const none = fitted(200);
    expect(none.size).toBeGreaterThan(200);
    for (const text of none.left) expect(text).toMatch(/^x+… \[truncated \d+ characters\]$/);
  });

  it("fits a declared result to the last byte where the marks alone do", () => {
    const withTexts = (text: string) => ({ failed: 7, texts: { first: text, second: text, third: text } });
    const marks = bytes(JSON.stringify(withTexts("…")));
    for (let limit = marks; limit < marks + 200; limit++) {
      const { value, text } = fitJson(withTexts("x".repeat(500)), limit, { keepProperties: true });
      expect(bytes(text)).toBeLessThanOrEqual(limit);
      if (limit === marks) expect(value).toEqual(withTexts("…"));
    }
    const { value } = fitJson(withTexts("x".repeat(500)), marks - 1, { keepProperties: true });
    expect(Object.values((value as ReturnType<typeof withTexts>).texts)).not.toContain("…");
  });

  it("leaves out properties when there are more than fit", () => {
    const wide = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`property${i}`, i]));
    const { text } = fitJson(wide, 1_024);
    expect(bytes(text)).toBeLessThanOrEqual(1_024);
    expect(Object.keys(JSON.parse(text) as object).length).toBeGreaterThan(10);
  });

  it("always gives valid JSON within the limit", () => {
    let cut = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const value = anyValue(sequence(seed * 7919));
      for (const indent of [0, 2]) {
        for (const limit of [1_024, 4_096]) {
          const { text, value: kept, shortened } = fitJson(value, limit, { indent });
          expect(bytes(text)).toBeLessThanOrEqual(limit);
          expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(kept)));
          if (shortened) cut++;
          else expect(kept).toBe(value);
        }
      }
    }
    expect(cut).toBeGreaterThan(200);
  });

  it("copes with a result of the size SAP may send", () => {
    const list = Array.from({ length: 2_000 }, (_, i) => row(i, 5_000));
    const started = performance.now();
    const { text } = fitJson(list, 1024 * 1024, { indent: 2 });
    expect(bytes(text)).toBeLessThanOrEqual(1024 * 1024);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
