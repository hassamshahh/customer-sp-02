// The live appointment block: the patient's own upcoming appointments, read from the calendar at
// reply time (invariant 3) for a sender matched by phone or email (invariant 4).
import { escapeXml } from "../../core/grounding.ts";
import type { AppointmentFacts } from "../../core/types.ts";

export function buildAppointmentBlock(appointments: AppointmentFacts[]): string {
  const items = appointments
    .map((a) => `  <appointment><doctor>${escapeXml(a.doctorName)}</doctor><starts_at>${escapeXml(a.startsAt)}</starts_at></appointment>`)
    .join("\n");
  return `<live_appointment_data>\n${items || "  <none/>"}\n</live_appointment_data>`;
}
