/**
 * tests/regression/package-contents.test.ts
 *
 * N4: the npm package contains only compiled JavaScript and the listed
 * documents. `main` had no `files` allowlist and published 302 files,
 * including sources, tests, source maps and the unused dist/generated tree.
 * Works with or without a build: it checks that nothing outside the allowlist
 * would be published.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, it, expect } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

const ALLOWED = [
  /^dist\/(?!generated\/)[^]+\.js$/,
  // The types of the one module that programs import (docs/adr/0028).
  /^dist\/flow-content\.d\.ts$/,
  /^(README|CHANGELOG|SECURITY)\.md$/,
  /^LICENSE$/,
  /^\.env\.example$/,
  /^package\.json$/,
];

describe("npm package contents (N4)", () => {
  it("publishes only allowlisted files", () => {
    // Through a shell, because npm is a batch file on Windows; the command is a constant.
    const result = spawnSync("npm pack --dry-run --json --ignore-scripts", {
      shell: true,
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, NPM_CONFIG_UPDATE_NOTIFIER: "false", NPM_CONFIG_FUND: "false" },
    });
    expect(result.status, result.stderr).toBe(0);
    const [pack] = JSON.parse(result.stdout) as Array<{ files: Array<{ path: string }> }>;
    const paths = (pack?.files ?? []).map((f) => f.path);
    expect(paths.filter((p) => !ALLOWED.some((re) => re.test(p)))).toEqual([]);
    expect(paths).toEqual(expect.arrayContaining(["package.json", "README.md", "LICENSE", "SECURITY.md"]));
  });
});
