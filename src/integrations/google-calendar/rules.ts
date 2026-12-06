import type { ClinicConfig } from "../../config/client.ts";
import type { SlotRules } from "../../appointments/slots.ts";

// The slot rules a calendar adapter works from, taken from the clinic settings.
export function slotRules(clinic: ClinicConfig, timezone: string): SlotRules {
  return {
    timezone,
    slotMinutes: clinic.slotMinutes,
    bufferMinutes: clinic.bufferMinutes,
    doctors: clinic.doctors.map((d) => ({ id: d.id, days: d.days, open: d.open, close: d.close })),
  };
}
