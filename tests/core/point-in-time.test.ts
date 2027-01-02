/**
 * tests/core/point-in-time.test.ts
 *
 * The times that a caller gives. One that is read for another instant moves the limit of a report, or of a retry in a
 * queue, without a word.
 */

import { describe, expect, it } from "vitest";
import { epochMilliseconds, pointInTime } from "../../src/core/point-in-time.js";

describe("a point in time", () => {
  it.each([
    ["2026-12-24T08:00:00Z", "2026-12-24T08:00:00.000Z"],
    ["2026-12-24T08:00:00.250+01:00", "2026-12-24T07:00:00.250Z"],
    ["2026-12-31T23:30-05:00", "2027-01-01T04:30:00.000Z"],
    ["2024-02-29T00:00:00z", "2024-02-29T00:00:00.000Z"],
    ["2000-02-29T00:00:00Z", "2000-02-29T00:00:00.000Z"],
    ["0000-02-29T00:00:00Z", "0000-02-29T00:00:00.000Z"],
  ])("is read from %s", (text, instant) => {
    expect(pointInTime("from", text)?.toISOString()).toBe(instant);
  });

  it.each(["2026-02-29", "1900-02-29", "2026-02-30", "2026-02-31", "2026-04-31", "2026-11-31"])(
    "isn't moved to another day when there is no %s",
    (day) => {
      for (const time of ["T00:00:00Z", "T23:59:59Z", "T12:00:00+14:00"]) {
        expect(() => pointInTime("createdBefore", `${day}${time}`)).toThrow(
          `createdBefore has a day that doesn't exist: ${day}`,
        );
      }
    },
  );

  it.each(["2026-12-24T08:00:00", "2026-12-24", "2026-02-32T00:00:00Z", "2026-13-01T00:00:00Z", "", " ", "yesterday"])(
    "isn't guessed from %j",
    (text) => {
      expect(() => pointInTime("to", text)).toThrow("to must be an ISO 8601 time with a zone");
    },
  );

  it("is left out if the caller gives none", () => {
    expect(pointInTime("from", undefined)).toBeUndefined();
    expect(epochMilliseconds("createdAfter", undefined)).toBeUndefined();
  });

  it("is written in the milliseconds since 1970", () => {
    expect(epochMilliseconds("createdAfter", "2026-12-24T09:00:00.250+01:00")).toBe("1798099200250");
    expect(epochMilliseconds("createdAfter", "1970-01-01T00:00:00.001Z")).toBe("1");
  });

  // Some programs send the first two for "no time". The last one is half an hour before 1970.
  it.each(["0001-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "1970-01-01T00:30:00+01:00"])(
    "is no limit if nothing can be before it: %s",
    (text) => {
      expect(() => epochMilliseconds("createdAfter", text)).toThrow(
        "createdAfter must be later than 1970-01-01T00:00:00Z",
      );
    },
  );
});
