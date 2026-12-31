/**
 * src/core/unknown-outcome.ts
 *
 * A change that SAP may have made although its answer is an error, such as a time-out or the status 500.
 */

import { toErrorResult, withAdvice, type McpToolResult } from "./errors.js";
import type { RequestContext } from "./http/types.js";

/** The error with `advice`, or undefined if SAP can't have made the change. */
export function maybeDone(error: unknown, { requests }: RequestContext, advice: string): McpToolResult | undefined {
  const { changes = 0, refused = 0 } = requests ?? {};
  return changes > refused ? withAdvice(toErrorResult(error), advice) : undefined;
}
