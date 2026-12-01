/**
 * src/config/env-file.ts
 *
 * Loads a `.env` file for the entry points. dotenv writes its diagnostics
 * (debug output, the "injecting env" message, vault warnings) with
 * console.log, i.e. to stdout, which would corrupt the STDIO transport; they
 * are therefore always off here, whatever DOTENV_CONFIG_DEBUG or
 * DOTENV_CONFIG_QUIET say, and the dotenv vault (DOTENV_KEY) is not used.
 *
 * Honoured: DOTENV_CONFIG_PATH (default `./.env`), DOTENV_CONFIG_ENCODING and
 * DOTENV_CONFIG_OVERRIDE=true. Variables already set win unless override is set.
 */

import { configDotenv } from "dotenv";

export function loadEnvFile(
  env: Record<string, string | undefined> = process.env,
  target: Record<string, string | undefined> = process.env,
): void {
  const parsed: Record<string, string> = {};
  configDotenv({
    path: env["DOTENV_CONFIG_PATH"] || undefined,
    encoding: env["DOTENV_CONFIG_ENCODING"] || "utf8",
    processEnv: parsed,
    quiet: true,
    debug: false,
  });
  const override = env["DOTENV_CONFIG_OVERRIDE"] === "true";
  for (const [key, value] of Object.entries(parsed)) {
    if (override || target[key] === undefined) target[key] = value;
  }
}
