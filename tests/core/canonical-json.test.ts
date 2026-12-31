/**
 * tests/core/canonical-json.test.ts
 *
 * The canonical form of RFC 8785, with the samples of its sections 3.2.2 to 3.2.4 and its appendix B
 * (https://www.rfc-editor.org/rfc/rfc8785). A caller that hashes its arguments the same way has to get
 * the value that an audit record holds.
 */

import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { canonicalDigest, canonicalJson, NotCanonicalError } from "../../src/core/canonical-json.js";

/** The number with these IEEE 754 bits. */
const double = (bits: string) => Buffer.from(bits, "hex").readDoubleBE();

describe("canonical JSON (RFC 8785)", () => {
  it("writes the sample of section 3.2.2 as the bytes of section 3.2.4", () => {
    const sample: unknown = JSON.parse(String.raw`{
      "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
      "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
      "literals": [null, true, false]
    }`);
    const bytes = `
      7b 22 6c 69 74 65 72 61 6c 73 22 3a 5b 6e 75 6c 6c 2c 74 72
      75 65 2c 66 61 6c 73 65 5d 2c 22 6e 75 6d 62 65 72 73 22 3a
      5b 33 33 33 33 33 33 33 33 33 2e 33 33 33 33 33 33 33 2c 31
      65 2b 33 30 2c 34 2e 35 2c 30 2e 30 30 32 2c 31 65 2d 32 37
      5d 2c 22 73 74 72 69 6e 67 22 3a 22 e2 82 ac 24 5c 75 30 30
      30 66 5c 6e 41 27 42 5c 22 5c 5c 5c 5c 5c 22 2f 22 7d`;
    const expected = Buffer.from(bytes.replace(/\s/g, ""), "hex");
    expect(Buffer.from(canonicalJson(sample), "utf8")).toEqual(expected);
    expect(canonicalDigest(sample)).toBe(createHash("sha256").update(expected).digest("hex"));
  });

  it("sorts members by UTF-16 code units, as section 3.2.3 asks for", () => {
    const sample = {
      "\u20ac": "Euro Sign",
      "\r": "Carriage Return",
      "\ufb33": "Hebrew Letter Dalet With Dagesh",
      "1": "One",
      "\ud83d\ude00": "Emoji: Grinning Face",
      "\u0080": "Control",
      "\u00f6": "Latin Small Letter O With Diaeresis",
    };
    const texts = [...canonicalJson(sample).matchAll(/:"([^"]+)"/g)].map((match) => match[1]);
    expect(texts).toEqual([
      "Carriage Return",
      "One",
      "Control",
      "Latin Small Letter O With Diaeresis",
      "Euro Sign",
      "Emoji: Grinning Face",
      "Hebrew Letter Dalet With Dagesh",
    ]);
  });

  it.each([
    ["0000000000000000", "0"],
    ["8000000000000000", "0"],
    ["0000000000000001", "5e-324"],
    ["8000000000000001", "-5e-324"],
    ["7fefffffffffffff", "1.7976931348623157e+308"],
    ["4340000000000000", "9007199254740992"],
    ["4430000000000000", "295147905179352830000"],
    ["44b52d02c7e14af5", "9.999999999999997e+22"],
    ["44b52d02c7e14af6", "1e+23"],
    ["444b1ae4d6e2ef4f", "999999999999999900000"],
    ["444b1ae4d6e2ef50", "1e+21"],
    ["3eb0c6f7a0b5ed8c", "9.999999999999997e-7"],
    ["3eb0c6f7a0b5ed8d", "0.000001"],
    ["41b3de4355555557", "333333333.33333343"],
    ["becbf647612f3696", "-0.0000033333333333333333"],
    ["43143ff3c1cb0959", "1424953923781206.2"],
  ])("writes the number %s of appendix B as %s", (bits, text) => {
    expect(canonicalJson([double(bits)])).toBe(`[${text}]`);
  });

  it("gives the same digest for the same data in another order and with other white space", () => {
    const one = canonicalDigest(JSON.parse('{"b":[1,{"y":2,"x":null}],"a":"ü"}'));
    expect(canonicalDigest(JSON.parse('{ "a" : "\\u00fc",\n "b" : [ 1.0, { "x" : null, "y" : 2 } ] }'))).toBe(one);
    expect(canonicalDigest(JSON.parse('{"b":[{"y":2,"x":null},1],"a":"ü"}'))).not.toBe(one);
  });

  it("keeps a member with a name that means something to JavaScript", () => {
    const text = '{"__proto__":{"a":1},"constructor":2}';
    expect(canonicalJson(JSON.parse(text))).toBe(text);
  });

  it("treats a member without a value as JSON does", () => {
    expect(canonicalJson({ a: undefined, b: [undefined] })).toBe('{"b":[null]}');
  });

  it.each([
    ["half of a surrogate pair in a text", { a: ["x\ud800"] }, "text that isn't valid Unicode"],
    ["half of a surrogate pair in a name", { "\udc00": 1 }, "text that isn't valid Unicode"],
    ["a number beyond the range", JSON.parse('{"a":1e400}') as unknown, "a value that JSON doesn't have"],
    ["no number", [Number.NaN], "a value that JSON doesn't have"],
    ["a function", [() => 1], "a value that JSON doesn't have"],
  ])("has no form for %s, and says so without the value", (_what, value, message) => {
    expect(() => canonicalJson(value)).toThrow(new NotCanonicalError(message));
  });

  it("refuses nesting that no tool needs, before the stack ends", () => {
    const nested = (levels: number) => JSON.parse(`${"[".repeat(levels)}${"]".repeat(levels)}`) as unknown;
    expect(canonicalJson(nested(500))).toHaveLength(1_000);
    expect(() => canonicalJson(nested(100_000))).toThrow(new NotCanonicalError("more than 500 levels"));
  });
});
