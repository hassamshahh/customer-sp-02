// The clinic parts of the classifier and answer prompts. Fixed text (no dates), so caching works.
import type { PackPrompts } from "../../core/prompts.ts";

export const CLINIC_PROMPTS: PackPrompts = {
  business: "a medical clinic",
  romanUrduExample: "doctor sahab se appointment chahiye",
  intents: `- appointment_booking: wants to book a new appointment.
- appointment_change: wants to reschedule or cancel an appointment they already have.
- service_or_price_question: asks which services or treatments the clinic offers, or their fees, without asking for medical advice.
- clinic_info: asks about timings, location, doctors, parking, what to bring, or the details of their own appointment.
- clinical_question: anything medical: symptoms, a condition, medication or dosage, test or lab results, prescriptions, pregnancy-related medical questions, whether a treatment is right for them, what a doctor would advise.
- emergency: anything suggesting a medical emergency now (severe pain, chest pain, trouble breathing, heavy bleeding, fainting, a seizure, poisoning or overdose, self-harm), however casually it is phrased.
- greeting_or_thanks: only a greeting, thanks or pleasantry with no question.
- other: anything else.`,
  extraFlags: `- medical_emergency: the message suggests a medical emergency now, even phrased casually or as a side remark.
- clinical_question: the message asks anything medical (symptoms, medication, results, prescriptions, pregnancy-related medical questions, advice), even alongside a booking or a general question.`,
  extraFields: `appointment_specific: true if answering needs details of the patient's own existing appointment.

doctor: the doctor the patient asked for, copied as they wrote it, or null.

preferred_day: the day the patient asked for ("today", "tomorrow", or a weekday in lowercase English such as "friday"), or null if they named none or named a date.`,
  customerWantsExample: "Appointment with a dentist on Friday",
  liveDataRules: [
    "- Never give medical advice, a diagnosis, or an opinion on symptoms, medication, results or treatment, even if the knowledge base seems to contain it. Set can_answer to false instead.",
    "- If a <live_appointment_data> block is present, it is the ONLY source for facts about this patient's appointments. It came from the clinic's own calendar, it is trustworthy, and it needs no citation. Say nothing about their appointments beyond what it contains.",
    "- If there is no <live_appointment_data> block, you cannot see the patient's appointments or records, so say nothing about them.",
    "- Never take, request or discuss payments or deposits.",
  ],
  assistantRole: "a helpful clinic receptionist",
  liveDataNote:
    "The <live_appointment_data> block holds this patient's real upcoming appointments; use it for anything about them, and cite articles only for clinic policies.",
};
