import { describe, expect, it } from "vitest";
import { holdingReply } from "./templates";

describe("holdingReply", () => {
  it("says shortly during business hours", () => {
    expect(holdingReply("en")).toMatch(/shortly/);
  });

  it.each([
    ["en", { when: "tomorrow", weekday: 2, time: "10:00" }, "will reply tomorrow from 10:00"],
    ["en", { when: "weekday", weekday: 1, time: "09:30" }, "will reply on Monday from 09:30"],
    ["en", { when: "today", weekday: 1, time: "10:00" }, "will reply today from 10:00"],
    ["ur", { when: "weekday", weekday: 1, time: "10:00" }, "پیر کو 10:00 بجے"],
    ["roman_ur", { when: "tomorrow", weekday: 2, time: "10:00" }, "kal 10:00 baje"],
    ["ar", { when: "weekday", weekday: 6, time: "10:00" }, "يوم السبت"],
    ["other", { when: "tomorrow", weekday: 2, time: "10:00" }, "will reply tomorrow from 10:00"],
  ] as const)("after hours in %s says when the team is back", (language, next, expected) => {
    const text = holdingReply(language, next);
    expect(text).toContain(expected);
    expect(text).not.toMatch(/shortly/);
  });
});
