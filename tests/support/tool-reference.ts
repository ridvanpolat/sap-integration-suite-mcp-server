/**
 * tests/support/tool-reference.ts
 *
 * What docs/tools.md tells an operator about a tool.
 */

import { readFileSync } from "node:fs";

export const TOOL_REFERENCE = readFileSync(new URL("../../docs/tools.md", import.meta.url), "utf8");

/** The requests that a tool sends: a kind of call, and its number of requests. */
export function documentedRequests(tool: string): Record<string, string> {
  const section = TOOL_REFERENCE.split("\n### ").find((part) => part.startsWith(`\`${tool}\`\n`));
  const table = section?.split("| One call | Requests to SAP |\n|---|---|\n")[1]?.split("\n\n")[0] ?? "";
  return Object.fromEntries(table.split("\n").map((row) => row.slice(2, -2).split(" | ") as [string, string]));
}
