/**
 * tests/core/queue-times.test.ts
 *
 * Which times can be the only limit of a move or a retry in a queue. One that leaves every message would let integration
 * flows process all their business documents again, without anybody saying so (docs/adr/0018).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { epochMilliseconds, requireLimit } from "../../src/core/queue-times.js";

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-24T12:00:00Z") }));
afterEach(() => void vi.useRealTimers());

const limit = (name: string, time: string) => ({ [name]: epochMilliseconds(name, time) ?? "" });

describe.each(["createdAfter", "createdBefore"])("%s", (name) => {
  it("is sent in the milliseconds since 1970", () => {
    expect(epochMilliseconds(name, "2026-12-24T09:00:00.250+01:00")).toBe("1798099200250");
    expect(epochMilliseconds(name, "1969-12-31T23:59:59Z")).toBe("-1000");
    expect(epochMilliseconds(name, undefined)).toBeUndefined();
  });

  // What some programs send for "no time", also in zones west of Greenwich, and times of a clock in another zone.
  it.each([
    ...["0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "1970-01-01T00:00:00.500Z", "1970-01-01T00:00:00-12:00"],
    ...["1970-12-31T23:59:59.999Z", "2026-12-24T12:05:00.001Z", "2026-12-24T15:00:00Z", "9999-12-31T23:59:59.9999999Z"],
  ])("doesn't say which messages are meant with %s", (time) => {
    expect(() => requireLimit(limit(name, time))).toThrow(
      `${name}: a time in 1970 or before, or one that is still to come`,
    );
    for (const other of [{ sender: "SHOP" }, limit("createdAfter", "2026-12-24T08:00:00Z")]) {
      expect(() => requireLimit({ ...limit(name, time), ...other })).not.toThrow();
    }
  });

  it.each(["1971-01-01T00:00:00Z", "2026-12-24T11:59:59Z", "2026-12-24T12:00:00Z", "2026-12-24T12:05:00Z"])(
    "says it with %s",
    (time) => {
      expect(() => requireLimit(limit(name, time))).not.toThrow();
    },
  );
});

it("names both times if neither says it", () => {
  const filters = {
    ...limit("createdAfter", "1970-01-01T00:00:00Z"),
    ...limit("createdBefore", "9999-12-31T00:00:00Z"),
  };
  expect(() => requireLimit(filters)).toThrow("createdAfter and createdBefore: a time in 1970 or before");
});
