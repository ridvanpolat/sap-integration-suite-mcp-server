/**
 * tests/regression/dependency-log.test.ts
 *
 * docs/dependencies.md is the decision log for dependencies: every direct dependency has an entry
 * that says what it is for, and no entry outlives its dependency. Versions are not part of the log
 * (they went stale with every update), so only membership is checked.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { describe, it, expect } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const read = (file: string) => readFileSync(path.join(REPO_ROOT, file), "utf8");

const pkg = JSON.parse(read("package.json")) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};
const log = read("docs/dependencies.md");

/** Package names in the first column of the table that directly follows a second-level heading. */
function documented(heading: string): string[] {
  const section = log.split(/^## /m).find((part) => part.startsWith(`${heading}\n`)) ?? "";
  const table = section.split(/^### /m)[0] ?? "";
  return table
    .split("\n")
    .filter((line) => line.startsWith("| `"))
    .flatMap((row) => [...(row.split("|")[1] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? ""))
    .sort();
}

describe("dependency decision log", () => {
  it.each([
    ["Runtime dependencies", pkg.dependencies],
    ["Development dependencies", pkg.devDependencies],
  ])("lists exactly the packages of: %s", (heading, dependencies) => {
    expect(Object.keys(dependencies).length).toBeGreaterThan(0);
    expect(documented(heading)).toEqual(Object.keys(dependencies).sort());
  });

  it("does not repeat versions, which package.json and the lockfile already hold", () => {
    const headers = log.split("\n").filter((line) => line.startsWith("| Package |"));
    expect(headers).toEqual([
      "| Package | Licence | Own size | Purpose and decision |",
      "| Package | Licence | Own size | Purpose |",
    ]);
  });
});
