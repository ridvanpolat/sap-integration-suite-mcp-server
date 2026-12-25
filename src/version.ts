/**
 * src/version.ts
 *
 * Name and version of the package, as traces and audit records report them. The version is
 * also MCP's serverInfo.version (previously hard-coded as "1.0.0" while the package was 1.1.0).
 */

import { readFileSync } from "node:fs";

export const PRODUCT_NAME = "sap-integration-suite-mcp-server";

let version: string | undefined;

/** Reads `version` from package.json (dist/ and src/ both sit one level below it). */
export function packageVersion(): string {
  if (version === undefined) {
    try {
      const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
        version?: unknown;
      };
      version = typeof pkg.version === "string" ? pkg.version : "0.0.0";
    } catch {
      version = "0.0.0";
    }
  }
  return version;
}
