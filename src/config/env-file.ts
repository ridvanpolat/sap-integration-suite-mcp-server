/**
 * src/config/env-file.ts
 *
 * Loads a `.env` file for the entry points with Node.js's built-in parser
 * (`util.parseEnv`). Nothing is written to stdout, which carries the STDIO
 * transport. A byte order mark at the start of the file is ignored, as dotenv
 * (used up to 2.0.1) did.
 *
 * Honoured: DOTENV_CONFIG_PATH (default `./.env`), DOTENV_CONFIG_ENCODING and
 * DOTENV_CONFIG_OVERRIDE=true. Variables already set win unless override is set.
 * A missing or unreadable file is ignored.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";

export function loadEnvFile(
  env: Record<string, string | undefined> = process.env,
  target: Record<string, string | undefined> = process.env,
): void {
  const file = path.resolve(env["DOTENV_CONFIG_PATH"] || ".env");
  let text: string;
  try {
    text = readFileSync(file, { encoding: (env["DOTENV_CONFIG_ENCODING"] || "utf8") as BufferEncoding });
  } catch {
    return;
  }
  const parsed = parseEnv(text.replace(/^\uFEFF/, ""));
  const override = env["DOTENV_CONFIG_OVERRIDE"] === "true";
  for (const [key, value] of Object.entries(parsed)) {
    if (value !== undefined && (override || target[key] === undefined)) target[key] = value;
  }
}
