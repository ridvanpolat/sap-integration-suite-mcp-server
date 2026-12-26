/**
 * tests/core/logger.test.ts
 *
 * A log line stays below 16 KB, where container runtimes split it, whatever a caller puts into an ID. What is cut
 * off can't show a part of a credential, and no text is so long that its line is missing.
 */

import { describe, expect, it } from "vitest";
import { createLogger } from "../../src/core/logger.js";
import { auditTargets, loggedText } from "../../src/core/redaction.js";
import { allTools } from "../support/tools.js";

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
    expect(record).toMatchObject({ message: `${"m".repeat(4_000)}…`, targets });
    const kept = (count: number, length: number) => {
      const ids = Array.from({ length: count }, () => "p".repeat(length));
      return (JSON.parse(lineOf({ targets: { ids } })) as { targets: typeof targets }).targets.ids;
    };
    expect(kept(25, 900)).toEqual(Array.from({ length: 25 }, () => `${"p".repeat(500)}…`));
    expect(kept(50, 900)).toEqual(Array.from({ length: 20 }, () => `${"p".repeat(100)}…`));
  });

  const CALL = { subject: "ann@acme.example", toolName: "sap_em_manage_queue", outcome: "success", durationMs: 12.5 };
  const APPROVAL = { approvalId: "0b9f6c0e-6f0f-4c57-9f43-2f1f3f0c9a11", approver: "p".repeat(200), ticket: "CHG0042" };
  const ten = (value: string) => Array.from({ length: 10 }, () => value);
  const many = (count: number, value: unknown) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`argument-${i}`, value]));

  it.each<[string, (long: string) => Record<string, unknown>]>([
    ["the ID of the request", (long) => ({ requestId: long, correlationId: `local.${long}` })],
    ["a path", (long) => ({ path: `/api/v1/${long}` })],
    ["a list", (long) => ({ targets: { ids: ten(long) } })],
    ["many arguments", (long) => ({ targets: many(2_000, long.slice(0, 200)) })],
    ["the name of an argument", (long) => ({ targets: { [long]: 1 } })],
    ["everything at once", (long) => ({ requestId: long, action: long, path: long, targets: many(30, ten(long)) })],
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

  // Else a caller could fill the other arguments and hide from which queue it moves which messages. A call that is
  // refused can have a list in place of each.
  it.each([
    { answer: "serves", least: 10 },
    { answer: "refuses", least: 1 },
  ])("names every target of a call that the server $answer, whatever is in them", async ({ answer, least }) => {
    const long = "\u0001".repeat(5_000);
    const tools = await allTools();
    for (const { name, inputSchema } of tools) {
      const args = Object.entries(inputSchema).map(([argument, schema]) => {
        const isList = answer === "refuses" || [["x"], [1]].some((list) => schema.safeParse(list).success);
        return [argument, isList ? ten(long) : long];
      });
      const targets = auditTargets(Object.fromEntries(args) as Record<string, unknown>);
      const ids = { subject: long, clientId: long, requestId: long, correlationId: long, action: long };
      const line = lineOf({ ...CALL, ...APPROVAL, ...ids, targets });
      expect(Buffer.byteLength(line), name).toBeLessThanOrEqual(MAX_LINE_BYTES);
      const written = (JSON.parse(line) as { targets: Record<string, unknown> }).targets;
      expect(Object.keys(written), name).toEqual(Object.keys(targets));
      const lists = Object.values(written).filter((value) => Array.isArray(value));
      expect(Math.min(10, ...lists.map((list) => list.length)), name).toBeGreaterThanOrEqual(least);
    }
    expect(tools.length).toBeGreaterThan(50);
  });

  it("fits with objects inside of objects as well", () => {
    const nested = (depth: number): unknown =>
      depth === 0 ? "x".repeat(50) : Object.fromEntries(["a", "b", "c"].map((name) => [name, nested(depth - 1)]));
    const line = lineOf({ ...CALL, details: nested(7) });
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
    expect(JSON.parse(line)).toMatchObject({ ...CALL, details: { a: {} }, shortened: true });
  });

  it("has no character that strict JSON readers refuse", () => {
    const emoji = `${"x".repeat(199)}😀`;
    const args = {
      packageId: "a\u0000b\u0000\ud800",
      name: `${emoji}😀`,
      tags: [`${emoji}😀`, "\udc00", "\\ud800 😀"],
    };
    const fields = { requestId: "\\\\u0000\u0000", path: `${"p".repeat(3_999)}😀`.repeat(5) };
    expect(JSON.parse(lineOf({ ...fields, targets: { ...auditTargets(args), "n\ud83d\u0000": 1 } }))).toMatchObject({
      requestId: "\\\\u0000\ufffd",
      path: `${"p".repeat(3_999)}\ufffd…`,
      targets: {
        packageId: "a\ufffdb\ufffd\ufffd",
        name: `${"x".repeat(199)}\ufffd…`,
        tags: [`${"x".repeat(199)}\ufffd…`, "\ufffd", "\\ud800 😀"],
        "n\ufffd\ufffd": 1,
      },
    });
  });

  const SECRET = "Zm9v".repeat(10);

  const CREDENTIALS = [`Bearer ${SECRET}`, `basic  ${SECRET}`, `User ${SECRET}, Organization ${SECRET}`];
  const isMarked = expect.stringMatching(/…$/) as string;
  it.each([...CREDENTIALS, `JSESSIONID=${SECRET}`])(
    "shows no part of a credential that a cut goes through: %s",
    (credential) => {
      for (let before = 0; before <= 200; before++) {
        const id = `${"x".repeat(before)} ${credential} ${"y".repeat(200)}`;
        const line = lineOf({ targets: auditTargets({ packageId: id, tags: [id] }) });
        expect(line, `${before} characters before it`).not.toContain(SECRET.slice(0, 3));
        expect(JSON.parse(line)).toMatchObject({ targets: { packageId: isMarked, tags: [isMarked] } });
      }
      // Only the first 20,000 characters are looked at. Another credential before it brings their end into the line.
      for (let left = 0; left <= credential.length; left++) {
        const id = `Bearer ${"a".repeat(20_000 - 14 - left)} - - - ${credential} ${"y".repeat(200)}`;
        const line = lineOf({ requestId: id, targets: auditTargets({ packageId: id, tags: [id] }) });
        expect(line, `${left} characters of it`).not.toMatch(/Zm9|aaa/);
      }
    },
  );

  it("masks a credential as a whole that has the sign of a cut inside", () => {
    expect(loggedText("JSESSIONID=first…second; Path=/")).toBe("JSESSIONID=[REDACTED]; Path=/");
    const both = "User first-user…second, Organization first-org…second";
    expect(loggedText(both)).toBe("User [REDACTED], Organization [REDACTED]");
  });

  // Far more than the patterns that mask credentials get to see.
  const STARTS = ["Bearer ", "User ", "User aaaaaaaa, Organization ", "JSESSIONID="];
  it.each(STARTS)("is written for a text of any length: %s", (start) => {
    const long = start + "a".repeat(6_000_000);
    const line = lineOf({ ...CALL, requestId: long, targets: auditTargets({ packageId: long, tags: [long] }) });
    expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
    const targets = { packageId: isMarked, tags: [isMarked] };
    expect(JSON.parse(line)).toMatchObject({ ...CALL, requestId: isMarked, targets });
  });

  it("keeps what only looks like the beginning of a credential", () => {
    expect(loggedText("Access denied for user ann")).toBe("Access denied for user ann");
    expect(loggedText("user ann".padStart(20_000))).toBe("user ann".padStart(20_000));
    const [denied, abuser] = ["user ann has no access".padStart(20_000), "abuser ann".padStart(20_000)];
    expect(loggedText(`${denied} to it`)).toBe(`${denied}…`);
    expect(loggedText(`${abuser} and others`)).toBe(`${abuser}…`);
  });

  it("names a target with 200 characters at most", () => {
    const [whole, cut] = ["x".repeat(200), "x".repeat(201)];
    const targets = auditTargets({ packageId: whole, name: cut, tags: [whole, cut, 7], count: 201 });
    expect(targets).toEqual({ packageId: whole, name: `${whole}…`, tags: [whole, `${whole}…`, 7], count: 201 });
    const ids = Array.from({ length: 11 }, (_, i) => `id-${i}`);
    expect(auditTargets({ ids })).toEqual({ ids: ids.slice(0, 10) });
  });

  it("masks the message of an error", () => {
    const error = new Error("Authorization: Bearer token-marker-123");
    expect(JSON.parse(lineOf({ error }))).toMatchObject({
      error: { name: "Error", message: "Authorization: Bearer [REDACTED]" },
    });
  });

  it("never fails its caller", () => {
    const broken = {
      get message(): string {
        throw new RangeError("Maximum call stack size exceeded");
      },
    };
    const kept = { level: "info", event: "audit", message: "[unserializable log record]" };
    expect(JSON.parse(lineOf(broken))).toMatchObject(kept);
    expect(JSON.parse(lineOf({ count: 1n }))).toMatchObject(kept);
  });
});
