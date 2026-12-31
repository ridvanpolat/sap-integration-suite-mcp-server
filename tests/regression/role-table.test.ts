/**
 * tests/regression/role-table.test.ts
 *
 * The role tables of docs/operations.md are made from the permission lists that `--check` uses. The
 * lists themselves are compared with SAP's documentation in tests/conformance.
 */

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { withRoleTables } from "../../scripts/role-table.js";

const runbook = readFileSync(new URL("../../docs/operations.md", import.meta.url), "utf8");

it("the role tables of the runbook are current (npm run docs:tools)", async () => {
  expect(await withRoleTables(runbook)).toBe(runbook);
});

it("the generator finds its place, or says that it is gone", async () => {
  await expect(withRoleTables("# Operations runbook\n")).rejects.toThrow(/markers/);
});
