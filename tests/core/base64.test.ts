/**
 * tests/core/base64.test.ts
 *
 * Files that a caller hands over as base64: read in every usual form, and nothing else passes for one.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fileIn, FileText } from "../../src/core/base64.js";

describe("a file in base64", () => {
  it("is the same in either alphabet, with or without padding and line breaks", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 200 }), fc.integer({ min: 1, max: 80 }), (bytes, width) => {
        const file = Buffer.from(bytes);
        const text = file.toString("base64");
        const lines = text.replace(new RegExp(`.{1,${width}}`, "g"), "$&\r\n");
        for (const form of [text, text.replace(/=/g, ""), file.toString("base64url"), lines]) {
          expect(fileIn(form)?.equals(file), form).toBe(true);
        }
      }),
    );
    expect(fileIn("-_-_")).toEqual(fileIn("+/+/"));
  });

  it.each(["Checked by the owner, this only renews the certificate", "AA=A", "A", "AAAA====", "AAAA.", "ÄÄÄÄ"])(
    "isn't in this text: %s",
    (text) => {
      expect(fileIn(text)).toBeUndefined();
    },
  );

  it("takes no longer to refuse when the text is made to be slow", () => {
    // `=+$` took time with the square of the length: 4 seconds for these 60 KB, and a day for 10 MB.
    const start = performance.now();
    for (const sign of ["=", " ", "\n", "-", "A="]) expect(fileIn(`${sign.repeat(60_000)}!`)).toBeUndefined();
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("is sent as the caller wrote it", () => {
    expect(JSON.stringify({ Value: new FileText("_w", Buffer.from("_w", "base64url")) })).toBe('{"Value":"_w"}');
  });
});
