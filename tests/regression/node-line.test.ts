/**
 * tests/regression/node-line.test.ts
 *
 * N12: one supported Node.js line across `engines`, the typings, the workflows and the container
 * image (docs/adr/0009). The image reference is written out in every FROM line, because Dependabot
 * does not read build arguments.
 */

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

const LINE = "24";

describe("supported Node.js line (N12)", () => {
  it("is the same in engines and typings", () => {
    const pkg = JSON.parse(read("package.json")) as {
      engines: { node: string };
      devDependencies: Record<string, string>;
    };
    const lock = JSON.parse(read("package-lock.json")) as {
      packages: Record<string, { version?: string; engines?: { node?: string } }>;
    };
    expect(pkg.engines.node).toBe(`>=${LINE}.0.0`);
    expect(lock.packages[""]?.engines?.node).toBe(pkg.engines.node);
    expect(pkg.devDependencies["@types/node"]).toMatch(new RegExp(`^\\^${LINE}\\.`));
    expect(lock.packages["node_modules/@types/node"]?.version).toMatch(new RegExp(`^${LINE}\\.`));
  });

  it("is the one every workflow runs on", () => {
    const versions = readdirSync(path.join(REPO_ROOT, ".github/workflows")).flatMap((file) =>
      [...read(`.github/workflows/${file}`).matchAll(/node-version:\s*(.+)/g)].map((m) => `${file}: ${m[1]?.trim()}`),
    );
    expect(versions.length).toBeGreaterThanOrEqual(2);
    expect(versions.filter((v) => !v.endsWith(`: ${LINE}`))).toEqual([]);
  });

  it("is the one the container image is built on, pinned by digest", () => {
    // Every stage starts from the same Node.js image, except the final one, which is assembled from
    // those stages in an empty image (tests/regression/container-image.test.ts).
    const images = [...read("Dockerfile").matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)/gm)].map((m) => m[1]);
    expect(images.at(-1)).toBe("scratch");
    const based = images.slice(0, -1);
    expect(based.length).toBe(3);
    expect(new Set(based).size).toBe(1);
    expect(based[0]).toMatch(new RegExp(`^node:${LINE}-alpine@sha256:[0-9a-f]{64}$`));
  });
});
