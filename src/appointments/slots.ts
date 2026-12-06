// Free appointment slots from the clinic's slot rules and the calendar's busy times. Pure: the
// caller passes the clock and the busy intervals, so the calendar adapters and the fake share it.
import type { Slot } from "../core/types.ts";
import type { PreferredDay } from "../verticals/clinic/vocabulary.ts";

export type DoctorHours = { id: string; days: number[]; open: string; close: string };
export type SlotRules = { timezone: string; slotMinutes: number; bufferMinutes: number; doctors: DoctorHours[] };
export type Busy = { start: string; end: string };

const WEEKDAY_INDEX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

type LocalDate = { year: number; month: number; day: number; weekday: number };

// The calendar date (and weekday) of an instant in a zone.
export function localDate(at: Date, timezone: string): LocalDate {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { year: Number(get("year")), month: Number(get("month")), day: Number(get("day")), weekday: WEEKDAY_INDEX[get("weekday")] ?? 0 };
}

// How far the zone is ahead of UTC at an instant, in milliseconds.
function zoneOffset(at: Date, timezone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return asUtc - Math.floor(at.getTime() / 1000) * 1000;
}

// The instant a wall-clock time ("09:30") happens on a local date in a zone.
export function zonedInstant(date: Pick<LocalDate, "year" | "month" | "day">, time: string, timezone: string): Date {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const guess = Date.UTC(date.year, date.month - 1, date.day, h, m);
  const first = guess - zoneOffset(new Date(guess), timezone);
  // Once more, in case the guess and the answer sit either side of a DST change.
  return new Date(guess - zoneOffset(new Date(first), timezone));
}

function addDays(date: LocalDate, days: number): LocalDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() };
}

const overlaps = (aStart: number, aEnd: number, b: Busy) => aStart < Date.parse(b.end) && Date.parse(b.start) < aEnd;

// Every free slot between from and to, earliest first. A slot is free when it, plus the buffer
// after it, overlaps nothing busy for that doctor.
export function freeSlots(rules: SlotRules, busy: Map<string, Busy[]>, from: Date, to: Date, doctorId?: string | null): Slot[] {
  const slotMs = rules.slotMinutes * 60_000;
  const bufferMs = rules.bufferMinutes * 60_000;
  const slots: Slot[] = [];
  const first = localDate(from, rules.timezone);
  const days = Math.ceil((to.getTime() - from.getTime()) / 86_400_000) + 1;

  for (const doctor of rules.doctors) {
    if (doctorId && doctor.id !== doctorId) continue;
    const taken = busy.get(doctor.id) ?? [];
    for (let i = 0; i <= days; i++) {
      const date = addDays(first, i);
      if (!doctor.days.includes(date.weekday)) continue;
      const close = zonedInstant(date, doctor.close, rules.timezone).getTime();
      for (let start = zonedInstant(date, doctor.open, rules.timezone).getTime(); start + slotMs <= close; start += slotMs + bufferMs) {
        if (start < from.getTime() || start >= to.getTime()) continue;
        if (taken.some((b) => overlaps(start, start + slotMs + bufferMs, b))) continue;
        slots.push({ doctorId: doctor.id, start: new Date(start).toISOString(), end: new Date(start + slotMs).toISOString() });
      }
    }
  }
  return slots.sort((a, b) => a.start.localeCompare(b.start) || a.doctorId.localeCompare(b.doctorId));
}

const DAY_NAMES: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

// True when the slot falls on the day the patient asked for ("tomorrow", "friday": the next one).
export function onPreferredDay(slot: Slot, day: PreferredDay, now: Date, timezone: string): boolean {
  const today = localDate(now, timezone);
  const slotDate = localDate(new Date(slot.start), timezone);
  if (day === "today" || day === "tomorrow") {
    const want = addDays(today, day === "today" ? 0 : 1);
    return slotDate.year === want.year && slotDate.month === want.month && slotDate.day === want.day;
  }
  const ahead = ((DAY_NAMES[day] ?? 0) - today.weekday + 7) % 7;
  const want = addDays(today, ahead);
  return slotDate.year === want.year && slotDate.month === want.month && slotDate.day === want.day;
}

// Up to `count` slots to offer: on the preferred day when one was asked for, one per start time.
export function pickSlots(slots: Slot[], options: { count: number; preferredDay?: PreferredDay | null; now: Date; timezone: string }): Slot[] {
  const wanted = options.preferredDay ? slots.filter((s) => onPreferredDay(s, options.preferredDay!, options.now, options.timezone)) : slots;
  const seen = new Set<string>();
  const picked: Slot[] = [];
  for (const s of wanted) {
    if (seen.has(s.start)) continue;
    seen.add(s.start);
    picked.push(s);
    if (picked.length === options.count) break;
  }
  return picked;
}

// "Tue 9 Dec 10:00", in the clinic's zone. Short enough for a WhatsApp button (20 characters).
export function formatSlotTime(start: string, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(start));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")} ${get("hour")}:${get("minute")}`;
}
