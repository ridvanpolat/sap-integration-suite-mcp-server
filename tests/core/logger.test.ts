/**
 * tests/core/logger.test.ts
 *
 * A log line stays below 16 KB, where container runtimes split it, whatever a caller puts into an ID.
 */

import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/core/logger.js";

const MAX_LINE_BYTES = 16_000;

/** What the logger writes for these fields. */
function lineOf(fields: Record<string, unknown>): string {
  const lines: string[] = [];
  createLogger({ level: "info", sink: (line) => lines.push(line) }).info("audit", fields);
  expect(lines).toHaveLength(1);
  return lines[0] ?? "";
}

describe("a log line", () => {
  it("keeps every value as long as all of it is short enough", () => {
    const fields = { message: "m".repeat(12_000), targets: { ids: Array.from({ length: 50 }, (_, i) => `id-${i}`) } };
    const record = JSON.parse(lineOf(fields)) as object;
    expect(record).toMatchObject(fields);
    expect(record).not.toHaveProperty("shortened");
  });

  it("is shortened from the first byte over the limit", () => {
    const room = MAX_LINE_BYTES - lineOf({ message: "" }).length;
    expect(JSON.parse(lineOf({ message: "m".repeat(room) }))).not.toHaveProperty("shortened");
    expect(JSON.parse(lineOf({ message: "m".repeat(room + 1) }))).toHaveProperty("shortened", true);
  });

  it("loses no more than it has to", () => {
    const targets = { ids: Array.from({ length: 50 }, (_, i) => `id-${i}`) };
    const record = JSON.parse(lineOf({ message: "m".repeat(20_000), targets })) as Record<string, unknown>;
    expect(record).toMatchObject({ message: `${"m".repeat(4_000)}… [truncated 16000 characters]`, targets });
    const paths = { paths: Array.from({ length: 50 }, () => "p".repeat(900)) };
    const { targets: shorter } = JSON.parse(lineOf({ targets: paths })) as { targets: typeof paths };
    expect(shorter.paths).toEqual(Array.from({ length: 10 }, () => `${"p".repeat(100)}… [truncated 800 characters]`));
  });

  const CALL = { subject: "ann@acme.example", toolName: "sap_em_manage_queue", outcome: "success", durationMs: 12.5 };
  const APPROVAL = { approvalId: "0b9f6c0e-6f0f-4c57-9f43-2f1f3f0c9a11", approver: "p".repeat(200), ticket: "CHG0042" };
  const many = (count: number, value: unknown) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`argument-${i}`, value]));

  it.each<[string, (long: string) => Record<string, unknown>]>([
    ["the ID of the request", (long) => ({ requestId: long, correlationId: `local.${long}` })],
    ["a path", (long) => ({ path: `/api/v1/${long}` })],
    ["a list", (long) => ({ targets: { ids: Array.from({ length: 10 }, () => long) } })],
    ["many arguments", (long) => ({ targets: many(2_000, long.slice(0, 200)) })],
    ["the name of an argument", (long) => ({ targets: { [long]: 1 } })],
    ["everything at once", (long) => ({ requestId: long, action: long, path: long, targets: many(30, [long, long]) })],
  ])("stays one line of JSON with all its fields if %s is long", (_, fieldsWith) => {
    // An escaped control character takes six bytes, and the second one three.
    for (const character of ["x", "\u{1}", "\u{4e2d}"]) {
      const fields = { ...CALL, ...APPROVAL, ...fieldsWith(character.repeat(50_000)) };
      const line = lineOf(fields);
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
      const record = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(record)).toEqual(["timestamp", "level", "event", ...Object.keys(fields), "shortened"]);
      expect(record).toMatchObject({ ...CALL, ...APPROVAL, shortened: true });
    }
  });
});
