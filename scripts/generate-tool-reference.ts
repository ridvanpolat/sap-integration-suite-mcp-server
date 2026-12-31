/**
 * scripts/generate-tool-reference.ts
 *
 * Writes docs/tools.md and the role tables of docs/operations.md.
 *
 * Run: npm run docs:tools
 */

import { readFileSync, writeFileSync } from "node:fs";
import { withRoleTables } from "./role-table.js";
import { toolReference } from "./tool-reference.js";

writeFileSync(new URL("../docs/tools.md", import.meta.url), await toolReference());
const runbook = new URL("../docs/operations.md", import.meta.url);
writeFileSync(runbook, await withRoleTables(readFileSync(runbook, "utf8")));
process.stderr.write("Wrote docs/tools.md and the role tables of docs/operations.md\n");
