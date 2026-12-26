/**
 * tests/regression/tool-reference.test.ts
 *
 * docs/tools.md is made from the tools themselves. Programs are written against it, so it has to fit.
 */

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { toolReference } from "../../scripts/tool-reference.js";

it("docs/tools.md is current (npm run docs:tools)", async () => {
  expect(await toolReference()).toBe(readFileSync(new URL("../../docs/tools.md", import.meta.url), "utf8"));
});
