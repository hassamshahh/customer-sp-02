// Offers of appointment times: fixed text plus reply buttons, built from free slots. Shared by the
// pipeline (a booking or change request) and the tap handler (Reschedule on a reminder).
import type { ClinicConfig } from "../../config/client.ts";
import type { Appointment, Language, ReplyButton, Slot } from "../../core/types.ts";
import { appointmentPayload } from "../../appointments/payload.ts";
import { formatSlotTime } from "../../appointments/slots.ts";
import { cancelButtonTitle, offerReply, rescheduleReply } from "./texts.ts";

export type Offer = { reply: string; buttons: ReplyButton[] };

export function doctorName(clinic: ClinicConfig, doctorId: string): string {
  return clinic.doctors.find((d) => d.id === doctorId)?.name ?? doctorId;
}

const TITLES = new Set(["dr", "doctor", "sahab", "sahib", "sahiba", "madam", "sir", "dktr", "ڈاکٹر", "صاحب", "د", "دكتور", "الدكتور", "الطبيب"]);
const tokens = (s: string) =>
  s
    .toLowerCase()
    .replace(/[.,]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !TITLES.has(t));

// The doctor the patient named, when exactly one configured doctor matches; otherwise null (offer all).
export function matchDoctor(clinic: ClinicConfig, asked: string | null | undefined): string | null {
  if (!asked) return null;
  const wanted = tokens(asked);
  if (!wanted.length) return null;
  const hits = clinic.doctors.filter((d) => tokens(d.name).some((t) => wanted.includes(t)));
  return hits.length === 1 ? hits[0]!.id : null;
}

export function slotLabel(clinic: ClinicConfig, timezone: string, slot: Pick<Slot, "doctorId" | "start">): string {
  return `${formatSlotTime(slot.start, timezone)}, ${doctorName(clinic, slot.doctorId)}`;
}

export function bookingOffer(clinic: ClinicConfig, timezone: string, slots: Slot[], language: Language): Offer {
  return {
    reply: offerReply(language, slots.map((s, i) => `${i + 1}. ${slotLabel(clinic, timezone, s)}`)),
    buttons: slots.map((s, i) => ({
      id: appointmentPayload({ action: "book", language, doctorId: s.doctorId, start: s.start }),
      title: `${i + 1} · ${formatSlotTime(s.start, timezone)}`,
    })),
  };
}

// Up to two new times plus a Cancel button (the third option on email).
export function rescheduleOffer(clinic: ClinicConfig, timezone: string, appointment: Appointment, slots: Slot[], language: Language): Offer {
  const moves = slots.slice(0, 2);
  const lines = moves.map((s, i) => `${i + 1}. ${slotLabel(clinic, timezone, s)}`);
  lines.push(`${moves.length + 1}. ${cancelButtonTitle(language)}`);
  return {
    reply: rescheduleReply(language, slotLabel(clinic, timezone, appointment), lines),
    buttons: [
      ...moves.map((s, i) => ({
        id: appointmentPayload({ action: "move", language, appointmentId: appointment.id, doctorId: s.doctorId, start: s.start }),
        title: `${i + 1} · ${formatSlotTime(s.start, timezone)}`,
      })),
      { id: appointmentPayload({ action: "cancel", language, appointmentId: appointment.id }), title: cancelButtonTitle(language) },
    ],
  };
}
