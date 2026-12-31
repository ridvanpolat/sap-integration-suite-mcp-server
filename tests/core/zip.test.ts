/**
 * tests/core/zip.test.ts
 *
 * The archive reader of docs/adr/0019: it reads what SAP exports, and gives up on everything that is
 * damaged, hides something or would grow without a limit.
 */

import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { readZip, ZipError } from "../../src/core/zip.js";
import { zipOf, type ZipEntry } from "../support/zip.js";

const LIMITS = { maxFiles: 10, maxBytes: 100_000 };
const read = (archive: Buffer) => readZip(archive, LIMITS);

describe("reading a ZIP archive", () => {
  it("gives every file, compressed or stored, and leaves out directories", async () => {
    const files = await read(
      zipOf([
        { path: "META-INF/", method: 0 },
        { path: "META-INF/MANIFEST.MF", content: "Bundle-Version: 1.0.5\r\n" },
        { path: "src/prüfung.txt", content: "stored", method: 0 },
        { path: "empty.txt" },
      ]),
    );
    expect(files.map(({ path, content }) => [path, content.toString()])).toEqual([
      ["META-INF/MANIFEST.MF", "Bundle-Version: 1.0.5\r\n"],
      ["src/prüfung.txt", "stored"],
      ["empty.txt", ""],
    ]);
  });

  it("reads an empty archive, and one with a comment that looks like an end record", async () => {
    expect(await read(zipOf([]))).toEqual([]);
    const comment = `a${zipOf([]).toString("latin1")}b`;
    expect(await read(zipOf([{ path: "a.txt", content: "a" }], { comment }))).toHaveLength(1);
  });

  it("takes paths as names: nothing is resolved or written", async () => {
    const files = await read(zipOf([{ path: "../../etc/passwd", content: "acme" }]));
    expect(files[0]?.path).toBe("../../etc/passwd");
  });

  const file: ZipEntry = { path: "a.txt", content: "a".repeat(5_000) };
  it.each<[string, Buffer, RegExp]>([
    ["text", Buffer.from("no archive at all, but long enough to look at"), /not a ZIP archive/],
    ["nothing", Buffer.alloc(0), /not a ZIP archive/],
    ["a cut archive", zipOf([file]).subarray(0, -1), /not a ZIP archive/],
    ["an encrypted file", zipOf([{ ...file, flags: 0x0801 }]), /encrypted/],
    ["another compression", zipOf([{ ...file, method: 12 }]), /other than Deflate/],
    ["ZIP64", zipOf([file], { count: 0xffff }), /ZIP64/],
    ["several parts", zipOf([file], { disk: 1 }), /several parts/],
    ["two files of one name", zipOf([file, file]), /same name/],
    ["a name that isn't UTF-8", zipOf([{ ...file, path: Buffer.from([0x61, 0xff]) }]), /UTF-8/],
    ["too many files", zipOf(Array.from({ length: 11 }, (_, n) => ({ path: `${n}.txt` }))), /more than 10 files/],
    ["more entries than there are", zipOf([file], { count: 2 }), /damaged directory/],
    ["a wrong checksum", zipOf([{ ...file, declares: { checksum: 1 } }]), /checksum/],
    ["a file outside the archive", zipOf([{ ...file, offset: 0x7fff_ffff }]), /damaged file header/],
    ["a length outside the archive", zipOf([{ ...file, declares: { packedBytes: 1_000_000 } }]), /ends after/],
    ["too much, as declared", zipOf([{ ...file, declares: { bytes: 100_001 } }]), /more than 100000 bytes/],
    ["more than declared", zipOf([{ ...file, declares: { bytes: 10 } }]), /size it declares/],
    ["less than declared", zipOf([{ ...file, declares: { bytes: 6_000 } }]), /checksum/],
    ["something in a file that declares none", zipOf([{ ...file, declares: { bytes: 0 } }]), /size it declares/],
  ])("refuses %s", async (_what, archive, reason) => {
    const failure = await read(archive).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(ZipError);
    expect((failure as Error).message).toMatch(reason);
  });

  it("stops at the limit when a small archive unpacks to a large file", async () => {
    const bomb = zipOf([{ path: "zeros", content: Buffer.alloc(20_000_000), declares: { bytes: 1_000 } }]);
    expect(bomb.length).toBeLessThan(25_000);
    await expect(read(bomb)).rejects.toThrow(ZipError);
  });

  it("answers any bytes with files or a ZipError", async () => {
    const good = zipOf([file, { path: "b.txt", content: "b", method: 0 }]);
    const change = fc.record({ at: fc.nat(good.length - 1), to: fc.nat(255) });
    await fc.assert(
      fc.asyncProperty(fc.array(change, { minLength: 1, maxLength: 4 }), async (changes) => {
        const archive = Buffer.from(good);
        for (const { at, to } of changes) archive[at] = to;
        try {
          for (const { content } of await read(archive)) expect(content.length).toBeLessThanOrEqual(LIMITS.maxBytes);
        } catch (err) {
          expect(err).toBeInstanceOf(ZipError);
        }
      }),
      { numRuns: 400 },
    );
  });
});
