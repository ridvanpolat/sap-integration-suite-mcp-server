/**
 * tests/characterization/golden.ts
 *
 * Read-only access to the immutable Phase 0 golden files.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

export const GOLDEN_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "__golden__");

export function readGolden<T>(name: string): T {
  return JSON.parse(readFileSync(path.join(GOLDEN_ROOT, "phase0", name), "utf8")) as T;
}
