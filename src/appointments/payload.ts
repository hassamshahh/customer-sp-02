// Button payloads for appointment actions. A tap returns the payload, which is data from the
// customer's device: it is parsed strictly and every action it names is checked again against the
// calendar and the sender before anything is written (invariants 4 and 10).
import { LANGUAGES, type Language } from "../core/types.ts";

export type AppointmentTap =
  // From an offer of times: book this slot.
  | { action: "book"; language: Language; doctorId: string; start: string }
  // From a reschedule offer: move this appointment to this slot.
  | { action: "move"; language: Language; appointmentId: string; doctorId: string; start: string }
  // From a reschedule offer or a reminder.
  | { action: "cancel"; language: Language; appointmentId: string }
  // From a reminder.
  | { action: "confirm"; language: Language; appointmentId: string }
  | { action: "reschedule"; language: Language; appointmentId: string };

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const DOCTOR = /^[a-z0-9-]{1,40}$/;
const time = (iso: string) => Date.parse(iso).toString(36);

export function appointmentPayload(tap: AppointmentTap): string {
  switch (tap.action) {
    case "book":
      return `appt:book:${tap.language}:${tap.doctorId}:${time(tap.start)}`;
    case "move":
      return `appt:move:${tap.language}:${tap.appointmentId}:${tap.doctorId}:${time(tap.start)}`;
    default:
      return `appt:${tap.action}:${tap.language}:${tap.appointmentId}`;
  }
}

function startOf(encoded: string | undefined): string | null {
  if (!encoded || !/^[0-9a-z]{1,12}$/.test(encoded)) return null;
  const ms = parseInt(encoded, 36);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

export function parseAppointmentPayload(payload: string | null | undefined): AppointmentTap | null {
  if (!payload || payload.length > 256) return null;
  const [prefix, action, lang, a, b, c, ...rest] = payload.split(":");
  if (prefix !== "appt" || rest.length || !LANGUAGES.includes(lang as Language)) return null;
  const language = lang as Language;
  if (action === "book") {
    const start = startOf(b);
    return a && DOCTOR.test(a) && start && c === undefined ? { action, language, doctorId: a, start } : null;
  }
  if (action === "move") {
    const start = startOf(c);
    return a && ID.test(a) && b && DOCTOR.test(b) && start ? { action, language, appointmentId: a, doctorId: b, start } : null;
  }
  if (action === "cancel" || action === "confirm" || action === "reschedule") {
    return a && ID.test(a) && b === undefined ? { action, language, appointmentId: a } : null;
  }
  return null;
}

// Email has no buttons: the offer lists the options by number, and a reply whose first line is just
// that number ("2", "2.", "#2", "option 2") picks it. Anything else is an ordinary message.
export function numberedChoice(text: string): number | null {
  const first = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? "";
  const m = /^(?:option\s*|#)?([1-3])[.)]?$/i.exec(first);
  return m ? Number(m[1]) : null;
}
