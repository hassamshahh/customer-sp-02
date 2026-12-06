import type pg from "pg";
import { clientConfig } from "../../client/config.ts";
import { clinicSettings, liveCalendar } from "../appointments/live.ts";
import { sendAppointmentReminders, type ReminderResult } from "../appointments/reminders.ts";
import { getEnabledModules } from "../db/settings.ts";

// Does nothing unless this is a clinic with the reminders module switched on.
export async function runAppointmentReminders(db: pg.Pool): Promise<ReminderResult | { skipped: string }> {
  const clinic = clinicSettings();
  if (!clinic) return { skipped: "not a clinic" };
  if (!(await getEnabledModules(db)).includes("appointment_reminders")) return { skipped: "module off" };
  return sendAppointmentReminders(db, clinic, clientConfig.businessName, { calendar: liveCalendar() });
}
