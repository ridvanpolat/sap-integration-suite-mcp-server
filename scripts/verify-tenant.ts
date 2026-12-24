/**
 * scripts/verify-tenant.ts
 *
 * Runs every read action of the server against a real tenant and writes docs/compatibility.md:
 * outcomes, error codes and field names, never a value of the tenant. No write and no destructive
 * action is run (scripts/verify/recorder.ts refuses everything but reads).
 *
 *   DOTENV_CONFIG_PATH=<settings file outside this repository> npx tsx scripts/verify-tenant.ts [output file]
 *
 * SAP's error texts go to stderr only, because they can name things on the tenant. Read the written
 * file before you commit it.
 */

import { realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadEnvFile } from "../src/config/env-file.js";
import { verifyTenant, type Settings } from "./verify/run.js";

const ROOT = realpathSync(path.resolve(import.meta.dirname, ".."));

/** The settings of the file and nothing else, so that a variable of the shell can't change the run. */
function readSettings(): Settings {
  const named = process.env["DOTENV_CONFIG_PATH"];
  if (!named) throw new Error("Set DOTENV_CONFIG_PATH to a settings file outside this repository.");
  const file = realpathSync(named);
  const inside = path.relative(ROOT, file);
  if (!inside.startsWith("..") && !path.isAbsolute(inside)) {
    throw new Error("The settings file is inside this repository. Move it out, so that it can't be committed.");
  }
  const settings: Record<string, string | undefined> = {};
  loadEnvFile({ DOTENV_CONFIG_PATH: file }, settings);
  return settings;
}

try {
  const output = path.resolve(process.argv[2] ?? path.join(ROOT, "docs/compatibility.md"));
  const report = await verifyTenant(readSettings(), { log: (line) => process.stderr.write(`${line}\n`) });
  writeFileSync(output, report);
  process.stdout.write(`Wrote ${output}. Read it before you commit it.\n`);
  // The clients in memory keep nothing open that matters.
  process.exit(0);
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
