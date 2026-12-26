/**
 * tests/core/content-hash.test.ts
 *
 * `content-hash/v1` (docs/content-hash.md) against its published test vectors. They were computed by a
 * program of its own, so a wrong hash here means that this server and others no longer agree.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CONTENT_HASH, contentHash } from "../../src/core/content-hash.js";
import { readZip } from "../../src/core/zip.js";
import { zipOf } from "../support/zip.js";

interface Vector {
  readonly name: string;
  readonly files: ReadonlyArray<{ readonly path: string; readonly base64: string }>;
  readonly hash: string | null;
}

const VECTORS = new URL("../../schemas/content-hash/v1-vectors.json", import.meta.url);
const published = readFileSync(VECTORS, "utf8");
const { format, vectors } = JSON.parse(published) as { format: string; vectors: Vector[] };
const filesOf = ({ files }: Vector) =>
  files.map(({ path, base64 }) => ({ path, content: Buffer.from(base64, "base64") }));

describe("content-hash/v1", () => {
  it.each(vectors.map((vector) => [vector.name, vector] as const))("gives the published hash: %s", (_name, vector) => {
    expect(contentHash(filesOf(vector)) ?? null).toBe(vector.hash);
  });

  it("has test vectors that nobody changed", () => {
    expect(format).toBe(CONTENT_HASH);
    // Others compute this hash. A new rule is content-hash/v2; vectors can only be added.
    const first = vectors.slice(0, 13);
    expect(createHash("sha256").update(JSON.stringify(first)).digest("hex")).toMatchInlineSnapshot(
      `"3b04d0c824c134daaf7a29045e815cf2cfea6056f8fbf0c0f7b167617a3829fa"`,
    );
  });

  it("is the same for one content in archives that look different", async () => {
    const limits = { maxFiles: 10, maxBytes: 10_000 };
    const a = { path: "a.txt", content: "acme" };
    const b = { path: "b/c.txt", content: "globex" };
    const packed = await readZip(zipOf([a, b]), limits);
    const stored = await readZip(
      zipOf(
        [
          { path: "b/", method: 0 },
          { ...b, method: 0 },
          { ...a, method: 0 },
        ],
        { comment: "later" },
      ),
      limits,
    );
    expect(contentHash(packed)).toBe(contentHash(stored));
  });

  it("changes with every byte outside a date line", async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: 1, maxLength: 40 }), fc.nat(), (bytes, position) => {
        const changed = Uint8Array.from(bytes);
        const at = position % bytes.length;
        changed[at] = (changed[at] ?? 0) ^ 1;
        const hashOf = (content: Uint8Array) => contentHash([{ path: "a.properties", content: Buffer.from(content) }]);
        expect(hashOf(changed)).not.toBe(hashOf(bytes));
      }),
    );
  });
});
