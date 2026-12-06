// Clinic vocabulary: intents, risk flags and escalation reasons only a clinic has. Plain data with
// no imports, so core types and labels can include it without an import cycle.

// The classifier's enum order; keep it stable (it is part of the cached schema).
export const CLINIC_INTENTS = [
  "appointment_booking",
  "appointment_change",
  "service_or_price_question",
  "clinic_info",
  "clinical_question",
  "emergency",
  "greeting_or_thanks",
  "other",
] as const;
export type ClinicIntent =
  | "appointment_booking"
  | "appointment_change"
  | "service_or_price_question"
  | "clinic_info"
  | "clinical_question"
  | "emergency";

// Mandatory clinic escalations (CLAUDE.md, clinic pack). Each flag is also the escalation reason.
export const CLINIC_RISK_FLAGS = ["medical_emergency", "clinical_question"] as const;
export type ClinicRiskFlag = (typeof CLINIC_RISK_FLAGS)[number];

// A day the patient asked for, resolved to a date in code (the prompt stays date-free for caching).
export const PREFERRED_DAYS = [
  "today",
  "tomorrow",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;
export type PreferredDay = (typeof PREFERRED_DAYS)[number];

export type ClinicReason =
  | ClinicRiskFlag
  | "appointment_not_found"
  | "appointment_needs_person"
  | "no_slots_available"
  | "calendar_unavailable";

export const CLINIC_REASON_LABEL: Record<ClinicReason, string> = {
  medical_emergency: "URGENT: possible medical emergency (the patient was sent the emergency number)",
  clinical_question: "Clinical or medical question (always handled by a person)",
  appointment_not_found: "Patient asked about an appointment we could not find for their number or email",
  appointment_needs_person: "Appointment request the assistant cannot complete on its own",
  no_slots_available: "Patient wants an appointment and no free slot was found",
  calendar_unavailable: "Needs the appointment calendar, and it could not be reached",
};

export const CLINIC_NEXT_STEP: Record<ClinicReason, string> = {
  medical_emergency: "Call or message the patient now. They were told to call the emergency number.",
  clinical_question: "Have a clinician reply. The assistant gives no medical advice.",
  appointment_not_found: "Find the appointment in the calendar (it may be under another number or email), then reply.",
  appointment_needs_person: "Check the calendar and arrange the appointment with the patient yourself.",
  no_slots_available: "Offer the patient a time yourself, or add availability to the calendar.",
  calendar_unavailable: "Check the calendar connection, then arrange the appointment with the patient yourself.",
};
