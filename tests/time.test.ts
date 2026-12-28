import { describe, expect, it } from "vitest";
import {
  addDays,
  isIsoDate,
  isIsoTime,
  localDate,
  localTime,
  localToInstant,
  tzOffsetMinutes,
  weekdayOfDate,
  zonedTimeToUtc,
} from "../src/time";

const BOGOTA = "America/Bogota";

describe("timezone helpers", () => {
  it("reports the Bogota offset as -300 minutes", () => {
    expect(tzOffsetMinutes(Date.UTC(2027, 0, 5, 19, 0), BOGOTA)).toBe(-300);
  });

  it("converts a local wall time to the UTC instant it denotes", () => {
    const instant = zonedTimeToUtc(2027, 1, 5, 14, 0, BOGOTA);
    expect(instant.toISOString()).toBe("2027-01-05T19:00:00.000Z");
  });

  it("formats the local date and time of an instant", () => {
    const instant = Date.UTC(2027, 0, 6, 2, 30);
    expect(localDate(instant, BOGOTA)).toBe("2027-01-05");
    expect(localTime(instant, BOGOTA)).toBe("21:30");
  });

  it("maps local dates to weekdays and adds days across month ends", () => {
    expect(weekdayOfDate("2027-01-05")).toBe(2);
    expect(weekdayOfDate("2027-01-03")).toBe(0);
    expect(addDays("2027-01-31", 1)).toBe("2027-02-01");
  });

  it("computes a local instant from date plus minutes from midnight", () => {
    expect(localToInstant("2027-01-05", 14 * 60, BOGOTA)).toBe(Date.UTC(2027, 0, 5, 19, 0));
  });

  it("validates ISO dates and times strictly", () => {
    expect(isIsoDate("2027-01-05")).toBe(true);
    expect(isIsoDate("2027-02-30")).toBe(false);
    expect(isIsoDate("05-01-2027")).toBe(false);
    expect(isIsoTime("14:00")).toBe(true);
    expect(isIsoTime("24:00")).toBe(false);
    expect(isIsoTime("9:00")).toBe(false);
  });
});
