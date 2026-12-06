// The clinic industry pack: appointments from a calendar, mandatory clinical escalations, a fixed
// emergency message. Built from the client's clinic settings.
import { z } from "zod";
import type { ClinicConfig, ModuleName } from "../../config/client.ts";
import type { AppointmentProvider, Classification } from "../../core/types.ts";
import { pickSlots, formatSlotTime } from "../../appointments/slots.ts";
import { INDUSTRY_MODULES } from "../industries.ts";
import type { IndustryPack, LiveLookup } from "../types.ts";
import { buildAppointmentBlock } from "./appointment-block.ts";
import { bookingOffer, doctorName, matchDoctor, rescheduleOffer } from "./offers.ts";
import { CLINIC_KEYWORDS, CLINIC_RULES, minimiseClinical } from "./policy.ts";
import { CLINIC_PROMPTS } from "./prompts.ts";
import { emergencyReply, guessLanguage } from "./texts.ts";
import { CLINIC_INTENTS, PREFERRED_DAYS, type PreferredDay } from "./vocabulary.ts";

const MINUTE = 60_000;

// The window a patient may book in: from the minimum notice to bookingDays ahead.
export function bookingWindow(clinic: ClinicConfig, now: Date): { from: Date; to: Date } {
  return { from: new Date(now.getTime() + clinic.minNoticeMinutes * MINUTE), to: new Date(now.getTime() + clinic.bookingDays * 1440 * MINUTE) };
}

async function lookup(
  clinic: ClinicConfig,
  timezone: string,
  c: Classification,
  calendar: AppointmentProvider,
  senderHandle: string | null,
  now: Date,
): Promise<LiveLookup> {
  if (c.intent === "appointment_booking") {
    const window = bookingWindow(clinic, now);
    const slots = await calendar.listSlots({ ...window, doctorId: matchDoctor(clinic, c.doctor) });
    const picked = pickSlots(slots, { count: 3, preferredDay: c.preferredDay ?? null, now, timezone });
    if (!picked.length) return { kind: "escalate", reason: "no_slots_available", detail: c.preferredDay ? `asked for ${c.preferredDay}` : null };
    return { kind: "fixed", ...bookingOffer(clinic, timezone, picked, c.language) };
  }

  const wantsOwn = c.intent === "appointment_change" || c.appointmentSpecific === true;
  if (!wantsOwn) return { kind: "none" };
  // Invariant 4: only the patient's own appointments, found by the number or address they wrote from.
  const own = senderHandle ? await calendar.findByPatient({ patientHandle: senderHandle, from: now }) : [];
  if (!own.length) return { kind: "escalate", reason: "appointment_not_found", detail: null };

  if (c.intent === "appointment_change") {
    if (own.length > 1) return { kind: "escalate", reason: "appointment_needs_person", detail: `${own.length} upcoming appointments` };
    const appointment = own[0]!;
    const slots = await calendar.listSlots({ ...bookingWindow(clinic, now), doctorId: appointment.doctorId });
    const picked = pickSlots(
      slots.filter((s) => s.start !== appointment.start),
      { count: 2, preferredDay: c.preferredDay ?? null, now, timezone },
    );
    return { kind: "fixed", ...rescheduleOffer(clinic, timezone, appointment, picked, c.language) };
  }

  return {
    kind: "appointments",
    appointments: own.map((a) => ({ doctorName: doctorName(clinic, a.doctorId), startsAt: formatSlotTime(a.start, timezone) })),
  };
}

export function clinicPack(clinic: ClinicConfig, timezone: string): IndustryPack {
  return {
    industry: "clinic",
    intents: CLINIC_INTENTS,
    ...CLINIC_RULES,
    classifierFlags: ["medical_emergency", "clinical_question"],
    classifierFields: {
      appointment_specific: z.boolean(),
      // Copied from the patient's message; matched against the configured doctors, never trusted.
      doctor: z.string().nullable(),
      preferred_day: z.enum(PREFERRED_DAYS).nullable(),
    },
    readClassifierFields: (out) => ({
      orderSpecific: false,
      orderReference: null,
      appointmentSpecific: out.appointment_specific === true,
      doctor: typeof out.doctor === "string" ? out.doctor.trim() || null : null,
      preferredDay: PREFERRED_DAYS.includes(out.preferred_day as PreferredDay) ? (out.preferred_day as PreferredDay) : null,
    }),
    keywordChecks: CLINIC_KEYWORDS,
    prompts: CLINIC_PROMPTS,

    liveDataConnected: ({ appointments }) => Boolean(appointments),
    async liveLookup(c, { appointments, senderHandle, now }) {
      if (!appointments) return { kind: "none" };
      try {
        return await lookup(clinic, timezone, c, appointments, senderHandle, now);
      } catch (error) {
        return { kind: "escalate", reason: "calendar_unavailable", detail: (error as Error).message };
      }
    },
    liveDataBlock: (input) => (input.appointments ? buildAppointmentBlock(input.appointments) : null),

    holdingText(reason, language, latestMessage) {
      if (reason !== "medical_emergency") return null;
      return emergencyReply(language === "other" ? guessLanguage(latestMessage) : language, clinic.emergencyNumber);
    },
    minimise: minimiseClinical,

    supportedModules: INDUSTRY_MODULES.clinic as readonly ModuleName[],
  };
}
