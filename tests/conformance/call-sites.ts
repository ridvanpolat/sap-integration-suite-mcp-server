/**
 * tests/conformance/call-sites.ts
 *
 * Which lines of src/domains send requests to SAP, and which of them a test run reached. A new tool
 * whose request no case reaches would otherwise pass the conformance test unnoticed.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RequestOptions, SapClient } from "../../src/core/apiClient.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * A request on a client, or a call that hands the client (or its context) to a helper that sends one. `optional` is a
 * client for what a call can do without. That `new` takes a client sends nothing.
 */
const CALLS = [
  /\b(?:client|optional)\s*\.\s*(?<at>get|post|put|patch|delete|request)\b/dg,
  // Type arguments hold no "=" and no "return", so a return type in the line before isn't taken for the name of the call.
  /(?<!\bnew\s)\b(?<at>\w+)(?:<(?:(?!\breturn\b)[^;()=])*>)?\(\s*(?:(?:ctx\.)?client|optional)\b(?!\s*[.:?])/dg,
  /\b(?<at>listLinked)\(\s*ctx\b(?!\s*[.:?])/dg,
];

/** `src/domains/<file>:<line>` of every call that sends a request. */
export function requestCallSites(): string[] {
  const files = readdirSync(path.join(ROOT, "src", "domains"), { recursive: true, encoding: "utf8" });
  return files
    .filter((file) => file.endsWith(".ts"))
    .flatMap((file) => {
      // Comments may mention a call; they are blanked out without moving anything.
      const source = readFileSync(path.join(ROOT, "src", "domains", file), "utf8").replace(
        /\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm,
        (comment) => comment.replace(/[^\n]/g, " "),
      );
      return CALLS.flatMap((pattern) =>
        [...source.matchAll(pattern)].map((match) => {
          const at = match.indices?.groups?.["at"]?.[0] ?? match.index;
          return `src/domains/${file.split(path.sep).join("/")}:${source.slice(0, at).split("\n").length}`;
        }),
      );
    })
    .sort();
}

/**
 * Collects the lines of src/domains on the stack of every request, from the call itself up to the
 * tool. Patches the client classes of the module registry the app was loaded into. The one of a plan sends
 * what several lines ask for only once, so it counts by itself.
 */
export async function traceCallSites(reached: Set<string>): Promise<() => void> {
  const { ScopedClient } = await import("../../src/core/http/verbs.js");
  const { PlanningClient } = await import("../../src/core/change-plan/planning-client.js");
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  const clients: Pick<SapClient, "request">[] = [ScopedClient.prototype, PlanningClient.prototype];
  const undo = clients.map((client) => {
    const original = client.request;
    client.request = function (this: SapClient, options: RequestOptions) {
      for (const [line] of (new Error().stack ?? "").matchAll(/src[\\/]domains[\\/][^\s:]+\.ts:\d+/g)) {
        reached.add(line.replaceAll("\\", "/"));
      }
      return original.call(this, options);
    } as typeof original;
    return () => (client.request = original);
  });
  return () => {
    undo.forEach((restore) => restore());
    Error.stackTraceLimit = limit;
  };
}
