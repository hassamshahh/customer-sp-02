// Clinic rules on top of the core gates. Mandatory escalations: anything medical (symptoms,
// medication, results, prescriptions, pregnancy-related medical questions) and anything suggesting
// an emergency. The AI never gives medical advice. Payments and deposits always go to a person
// (invariant 2). Keywords lean broad: a false positive costs a human look (and, for an emergency
// word, the emergency number), a miss could cost far more.
import type { Gate, PreAnswerRules } from "../../core/policy.ts";
import { terms, type KeywordCheck } from "../../core/risk-keywords.ts";
import type { Classification } from "../../core/types.ts";

const EMERGENCY = [
  terms(
    "emergency", "chest pain", "pain in my chest", "can't breathe", "cant breathe", "cannot breathe", "not breathing",
    "difficulty breathing", "trouble breathing", "unconscious", "passed out", "fainted", "fainting", "seizure", "fits",
    "heavy bleeding", "bleeding heavily", "bleeding a lot", "won't stop bleeding", "overdose", "poisoned", "poisoning",
    "heart attack", "stroke", "chest feels tight", "tight chest", "chest tightness", "arm is numb", "arm has gone numb", "swallowed bleach", "suicide", "kill myself", "end my life", "hurt myself",
  ),
  terms(
    "emergency", "seene mein dard", "seene me dard", "seenay mein dard", "saans nahi", "sans nahi", "saans nahin",
    "behosh", "be hosh", "bohat khoon", "khoon beh raha", "khoon nahi ruk", "dil ka daura", "zehar", "khudkushi",
    "dora para", "daura para", "goliyan kha li", "saari goliyan",
  ),
  terms("ایمرجنسی", "سینے میں درد", "سانس نہیں", "سانس لینے میں", "بے ہوش", "بیہوش", "خون بہہ رہا", "خون نہیں رک", "دل کا دورہ", "زہر", "خودکشی", "دورہ پڑا"),
  terms("طوارئ", "حالة طارئة", "ألم في الصدر", "ألم في صدري", "لا أستطيع التنفس", "ضيق تنفس", "ضيق في التنفس", "فاقد الوعي", "إغماء", "أغمي", "نزيف", "نوبة قلبية", "جلطة", "تسمم", "انتحار", "ابتلع", "بلع"),
];

const CLINICAL = [
  terms(
    "symptom", "symptoms", "pain", "painful", "ache", "fever", "cough", "infection", "swelling", "bleeding", "medicine",
    "medicines", "medication", "dose", "dosage", "tablet", "tablets", "pill", "pills", "antibiotic", "antibiotics",
    "prescription", "prescribe", "side effect", "side effects", "test result", "test results", "lab result", "lab results",
    "blood test", "my report", "my results", "diagnosis", "diagnose", "pregnant", "pregnancy", "is it safe to take",
  ),
  terms(
    "dawai", "dawa", "dard", "bukhar", "bukhaar", "khansi", "infection", "sujan", "goli", "goliyan", "nuskha",
    "report", "test ka result", "pregnant", "hamal", "hamla", "allergy",
  ),
  terms("دوائی", "دوا", "درد", "بخار", "کھانسی", "انفیکشن", "سوجن", "گولی", "گولیاں", "نسخہ", "رپورٹ", "حمل", "حاملہ", "علامات"),
  // Arabic attaches the article: list the "ال" forms too.
  terms(
    "دواء", "الدواء", "أدوية", "الأدوية", "أعراض", "الأعراض", "ألم", "الألم", "حمى", "الحمى", "سعال", "السعال", "عدوى",
    "العدوى", "تورم", "حبوب", "الحبوب", "جرعة", "الجرعة", "وصفة", "الوصفة", "نتائج التحاليل", "نتيجة التحليل", "حامل",
    "الحمل", "تشخيص", "التشخيص", "مضاد حيوي",
  ),
];

// Deposits and payments: never handled by the assistant (invariant 2).
const PAYMENT = [
  terms("deposit", "advance payment", "pay in advance", "payment link", "send payment", "bank transfer", "jazzcash", "easypaisa"),
  terms("advance dena", "advance jama", "advance bhej", "jama karwa", "jama karwana", "payment bhej", "paise bhej"),
  terms("ایڈوانس", "ڈپازٹ", "رقم جمع", "پیسے بھیج"),
  terms("عربون", "دفعة مقدمة", "إيداع", "تحويل المبلغ", "رابط الدفع"),
];

export const CLINIC_KEYWORDS: KeywordCheck[] = [
  ["medical_emergency", EMERGENCY],
  ["clinical_question", CLINICAL],
  ["money_request", PAYMENT],
];

const APPOINTMENT_INTENTS = new Set(["appointment_booking", "appointment_change"]);

export const CLINIC_RULES: PreAnswerRules = {
  intentFlags: { emergency: "medical_emergency", clinical_question: "clinical_question" },
  // An emergency outranks everything, even anger or a legal threat: the patient gets the number first.
  urgentFlags: ["medical_emergency"],
  extraFlags: ["clinical_question"],
  preAnswer(classification: Classification, { liveDataConnected }): Gate | null {
    // Booking, changing or reading an appointment needs the calendar (invariant 3).
    const needsCalendar = APPOINTMENT_INTENTS.has(classification.intent) || classification.appointmentSpecific === true;
    if (needsCalendar && !liveDataConnected) return { escalate: true, reason: "calendar_unavailable" };
    // Booking and changing are answered with fixed offers from the calendar, not from articles, so
    // they go ahead even before any policy is approved. (The core risk flags were checked already.)
    if (APPOINTMENT_INTENTS.has(classification.intent)) return { escalate: false };
    return null;
  },
};

// Nothing model-written about a clinical question travels beyond the message record (audit, alerts,
// Slack, CRM): the summary and "wants" become fixed text.
export function minimiseClinical(classification: Classification, keywordHits: string[]): Classification {
  const clinical =
    classification.intent === "clinical_question" ||
    classification.intent === "emergency" ||
    classification.flags.some((f) => f === "clinical_question" || f === "medical_emergency") ||
    keywordHits.some((f) => f === "clinical_question" || f === "medical_emergency");
  if (!clinical) return classification;
  return {
    ...classification,
    summaryForStaff: "Clinical question. Open the conversation to read it.",
    customerWants: "A reply from a clinician",
  };
}
