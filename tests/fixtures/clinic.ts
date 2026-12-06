import type { ClinicConfig } from "../../src/config/client.ts";

// A two-doctor clinic in Karachi, used by the clinic tests and the demo's expectations.
export const CLINIC: ClinicConfig = {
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
