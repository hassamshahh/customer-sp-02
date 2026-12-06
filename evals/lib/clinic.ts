// The clinic the clinic golden set runs against: settings, a fixed clock and a stand-in calendar.
// Only the calendar's network is faked; slot rules, identity matching and offers are the live code.
import type { ClinicConfig } from "../../src/config/client.ts";
import { FakeCalendar } from "../../src/integrations/google-calendar/fake.ts";
import { slotRules } from "../../src/integrations/google-calendar/rules.ts";

export const EVAL_TIMEZONE = "Asia/Karachi";
// Monday 7 Dec 2026, 10:00 in Karachi.
export const EVAL_NOW = new Date("2026-12-07T05:00:00Z");

export const EVAL_CLINIC: ClinicConfig = {
  emergencyNumber: "1122",
  doctors: [
    { id: "dr-sana", name: "Dr Sana Malik", calendarId: "sana@example.com", days: [1, 2, 3, 4, 5, 6], open: "09:00", close: "13:00" },
    { id: "dr-omar", name: "Dr Omar Farooq", calendarId: "omar@example.com", days: [1, 3, 5], open: "16:00", close: "18:00" },
  ],
  slotMinutes: 20,
  bufferMinutes: 0,
  minNoticeMinutes: 120,
  bookingDays: 14,
  offerHours: 24,
};

// +923001112233 has one appointment: Tuesday 8 Dec, 09:00, with Dr Sana Malik.
export function evalCalendar(): FakeCalendar {
  const calendar = new FakeCalendar(slotRules(EVAL_CLINIC, EVAL_TIMEZONE));
  calendar.add({
    doctorId: "dr-sana",
    start: "2026-12-08T04:00:00.000Z",
    end: "2026-12-08T04:20:00.000Z",
    patientHandle: "+923001112233",
    patientName: "Hina",
  });
  return calendar;
}
