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

/** What some programs send for "no time", also in zones west of Greenwich, and times of a clock in another zone. */
const NO_TIMES = [
  ...["0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "1970-01-01T00:00:00.500Z", "1970-01-01T00:00:00-12:00"],
  ...["1980-01-01T00:00:00Z", "2000-01-01T00:00:00Z", "2009-12-31T23:59:59.999Z", "2026-12-24T12:05:00.001Z"],
  ...["2026-12-24T15:00:00Z", "9999-12-31T23:59:59.9999999Z"],
];

describe.each(["createdAfter", "createdBefore"])("%s", (name) => {
  it("is sent in the milliseconds since 1970", () => {
    expect(epochMilliseconds(name, "2026-12-24T09:00:00.250+01:00")).toBe("1798099200250");
    expect(epochMilliseconds(name, "1969-12-31T23:59:59Z")).toBe("-1000");
    expect(epochMilliseconds(name, undefined)).toBeUndefined();
  });

  it.each(NO_TIMES)("doesn't say which messages are meant with %s", (time) => {
    expect(() => requireLimit(limit(name, time))).toThrow(
      `${name}: a time before 2010, or one that is still to come, doesn't say which messages are meant.`,
    );
    for (const other of [{ sender: "SHOP" }, limit("createdAfter", "2026-12-24T08:00:00Z")]) {
      expect(() => requireLimit({ ...limit(name, time), ...other })).not.toThrow();
    }
  });

  it.each(["2010-01-01T00:00:00Z", "2026-12-24T11:59:59Z", "2026-12-24T12:00:00Z", "2026-12-24T12:05:00Z"])(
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
  expect(() => requireLimit(filters)).toThrow(
    /^createdAfter and createdBefore: a time before 2010, or one that is still to come, doesn't say which messages are meant\. /,
  );
});

it.each(NO_TIMES)("takes the present time for the other end of an empty period that starts with %s", (time) => {
  const until = (end: string) => () => {
    requireLimit({ ...limit("createdAfter", time), ...limit("createdBefore", end) });
  };
  for (const now of ["2026-12-24T11:55:00Z", "2026-12-24T12:00:00Z", "2026-12-24T12:05:00Z"]) {
    expect(until(now), now).toThrow(
      /^createdAfter: a time before 2010.* nor does createdBefore with the present time next to it\..* allMessages: true instead/,
    );
  }
  // All that is older than that can be meant.
  expect(until("2026-12-24T11:54:59.999Z")).not.toThrow();
  expect(() => {
    requireLimit({ sender: "SHOP", ...limit("createdAfter", time), ...limit("createdBefore", "2026-12-24T12:00:00Z") });
  }).not.toThrow();
});

it.each(["2026-12-24T12:00:00Z", "9999-12-31T00:00:00Z"])("takes the last two minutes with the end %s", (end) => {
  const filters = { ...limit("createdAfter", "2026-12-24T11:58:00Z"), ...limit("createdBefore", end) };
  expect(() => requireLimit(filters)).not.toThrow();
});
