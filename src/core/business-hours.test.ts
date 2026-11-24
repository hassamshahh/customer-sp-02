import { describe, expect, it } from "vitest";
import { afterHours, businessHoursProblem, type BusinessHours } from "./business-hours";

// Monday to Saturday, 10:00 to 19:00 Pakistan time (UTC+5, no daylight saving).
const hours: BusinessHours = { timezone: "Asia/Karachi", days: [1, 2, 3, 4, 5, 6], open: "10:00", close: "19:00" };
const pkt = (iso: string) => new Date(`${iso}+05:00`);

describe("afterHours", () => {
  it("is quiet while the team is working", () => {
    expect(afterHours(hours, pkt("2026-10-05T12:00:00"))).toBeNull(); // Monday noon
    expect(afterHours(hours, pkt("2026-10-05T10:00:00"))).toBeNull(); // opening minute
  });

  it("says later today before opening", () => {
    expect(afterHours(hours, pkt("2026-10-05T08:30:00"))).toEqual({ when: "today", weekday: 1, time: "10:00" });
  });

  it("says tomorrow after closing on a working day", () => {
    expect(afterHours(hours, pkt("2026-10-05T19:00:00"))).toEqual({ when: "tomorrow", weekday: 2, time: "10:00" });
  });

  it("skips the day off", () => {
    // Saturday evening: Sunday is off, so Monday.
    expect(afterHours(hours, pkt("2026-10-10T20:00:00"))).toEqual({ when: "weekday", weekday: 1, time: "10:00" });
    // Sunday morning: Monday is tomorrow.
    expect(afterHours(hours, pkt("2026-10-11T09:00:00"))).toEqual({ when: "tomorrow", weekday: 1, time: "10:00" });
  });

  // The workspace's zone decides, not the server's: 06:00 UTC is 11:00 in Karachi.
  it("uses the workspace's time zone", () => {
    expect(afterHours(hours, new Date("2026-10-05T06:00:00Z"))).toBeNull();
    expect(afterHours({ ...hours, timezone: "Europe/London" }, new Date("2026-10-05T06:00:00Z"))).toEqual({
      when: "today",
      weekday: 1,
      time: "10:00",
    });
  });

  it("says nothing when no hours are set, or they are broken", () => {
    expect(afterHours(null, pkt("2026-10-05T23:00:00"))).toBeNull();
    expect(afterHours({ ...hours, timezone: "Mars/Olympus" }, pkt("2026-10-05T23:00:00"))).toBeNull();
  });
});

describe("businessHoursProblem", () => {
  it.each([
    [{ timezone: "Nowhere/Zone" }, /time zone/],
    [{ days: [] }, /working day/],
    [{ days: [7] }, /working day/],
    [{ open: "9am" }, /10:00/],
    [{ open: "20:00", close: "08:00" }, /after opening/],
  ])("rejects %j", (change, message) => {
    expect(businessHoursProblem({ ...hours, ...change })).toMatch(message);
  });

  it("accepts sensible hours", () => {
    expect(businessHoursProblem(hours)).toBeNull();
  });
});
