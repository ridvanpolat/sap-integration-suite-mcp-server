/**
 * tests/support/capture-stderr.ts
 *
 * Collects what the server writes to stderr (structured log and audit records) during a test.
 */

import { vi } from "vitest";

export interface CapturedStderr {
  readonly lines: string[];
  /** The captured lines parsed as JSON records. */
  records(): Array<Record<string, unknown>>;
  /** Records with this `event`. */
  events(event: string): Array<Record<string, unknown>>;
  restore(): void;
}

export function captureStderr(): CapturedStderr {
  const lines: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array, ...more: unknown[]) => {
    lines.push(
      ...String(chunk)
        .split("\n")
        .filter((line) => line.length > 0),
    );
    // As the real stream does, once it has handed the chunk over.
    const written = more.at(-1);
    if (typeof written === "function") process.nextTick(written);
    return true;
  });
  const records = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return {
    lines,
    records,
    events: (event) => records().filter((record) => record["event"] === event),
    restore: () => spy.mockRestore(),
  };
}
