// When a workspace's team is around, from its own settings. Pure: the caller passes the time.

export type BusinessHours = {
  // An IANA zone, e.g. "Asia/Karachi".
  timezone: string;
  // 0 = Sunday ... 6 = Saturday, the days the team works.
  days: number[];
  // "HH:MM", 24-hour, in that zone. The same hours every working day.
  open: string;
  close: string;
};

export type NextOpening = { when: "today" | "tomorrow" | "weekday"; weekday: number; time: string };

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function validTimezone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// Null when the hours make sense; otherwise what is wrong, in words an owner can act on.
export function businessHoursProblem(h: BusinessHours): string | null {
  if (!validTimezone(h.timezone)) return "Choose a time zone.";
  if (!h.days.length || h.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) return "Choose at least one working day.";
  if (!TIME.test(h.open) || !TIME.test(h.close)) return "Times must look like 10:00.";
  if (h.open >= h.close) return "Closing time must be after opening time (overnight hours aren't supported).";
  return null;
}

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localNow(now: Date, timezone: string): { weekday: number; time: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { weekday: WEEKDAY_INDEX[get("weekday")] ?? 0, time: `${get("hour")}:${get("minute")}` };
}

// Null while the team is working (or no hours are set): nothing to tell the customer. Otherwise
// when they are next back.
export function afterHours(hours: BusinessHours | null, now: Date): NextOpening | null {
  if (!hours || businessHoursProblem(hours)) return null;
  const { weekday, time } = localNow(now, hours.timezone);
  const workingToday = hours.days.includes(weekday);
  if (workingToday && time >= hours.open && time < hours.close) return null;
  if (workingToday && time < hours.open) return { when: "today", weekday, time: hours.open };

  for (let ahead = 1; ahead <= 7; ahead++) {
    const day = (weekday + ahead) % 7;
    if (hours.days.includes(day)) return { when: ahead === 1 ? "tomorrow" : "weekday", weekday: day, time: hours.open };
  }
  return null;
}
