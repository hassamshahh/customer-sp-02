// Deterministic backstop for the classifier (invariants 2 and 8). A hit forces escalation even
// if the model disagrees. False positives only cost a human look, so patterns lean broad, except
// for money: a *question about* the refund policy is answerable, a *demand for* a refund is not.
import type { RiskFlag } from "./types";

// \b is ASCII-only in JS, so bound terms by "not a letter" instead; works for Urdu/Arabic too.
export function terms(...words: string[]): RegExp {
  const alternation = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+")).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternation})(?![\\p{L}\\p{N}])`, "iu");
}

export function patterns(...sources: string[]): RegExp {
  return new RegExp(sources.join("|"), "iu");
}

const MONEY_DEMAND = [
  // English
  patterns(
    String.raw`\b(i|we)\s+(want|need|demand|expect|would like)\s+(a\s+|my\s+|the\s+|full\s+)*(refund|money\s+back|compensation|discount|reimbursement)`,
    String.raw`\b(refund|reimburse|compensate)\s+(me|us|my)\b`,
    String.raw`\b(give|send|return|pay)\s+(me\s+)?(back\s+)?my\s+money`,
    String.raw`\bmoney\s+back\b`,
    String.raw`\b(give|offer)\s+(me|us)\s+(a\s+)?(discount|voucher|coupon|free)`,
    String.raw`\bcharge\s*back\b`,
  ),
  // Roman Urdu
  patterns(
    String.raw`\brefund\s+(chahiye|chahie|chaiye|karo|kar\s+do|kardo|kare[nin]?|do|dein|dain|de\s+do)\b`,
    String.raw`\b(paise|paisay|pesay|paisa|raqam|rakam)\s+(wapas|wapis|wapass)\b`,
    String.raw`\b(discount|muawza|muawaza|harjana)\s+(chahiye|do|dein|dain|de\s+do)\b`,
  ),
  // Urdu
  terms("ریفنڈ چاہیے", "ریفنڈ کریں", "ریفنڈ کرو", "ریفنڈ دیں", "پیسے واپس", "رقم واپس", "معاوضہ", "ہرجانہ", "رعایت دیں"),
  // Arabic
  patterns("أريد\\s+(استرداد|استرجاع|تعويض|خصم)", "(أعيدوا|أرجعوا|رجعوا)\\s+(لي\\s+)?(أموالي|فلوسي|المبلغ)", "استرداد\\s+(أموالي|المبلغ)","(أطالب|أطلب)\\s+(ب)?(التعويض|تعويض|استرداد)"),
];

const LEGAL_OR_SAFETY = [
  terms(
    "lawyer", "attorney", "sue", "suing", "lawsuit", "court", "legal action", "consumer court", "police", "fir",
    "allergic", "allergy", "rash", "burn", "burned", "injured", "injury", "hospital", "poison",
  ),
  terms("wakeel", "vakeel", "adalat", "court", "police", "case karunga", "case kar dunga", "fir", "allergy", "zakhm", "hospital"),
  terms("وکیل", "عدالت", "پولیس", "قانونی کارروائی", "مقدمہ", "الرجی", "زخم", "ہسپتال", "جل گیا"),
  terms("محامي", "محكمة", "المحكمة", "الشرطة", "قضية", "إجراء قانوني", "حساسية", "حروق", "مستشفى", "إصابة", "تسمم"),
];

const PRIVACY = [
  patterns(
    String.raw`\b(delete|erase|remove)\s+(all\s+)?(my|our)\s+(data|information|info|details|account|personal)`,
    String.raw`\b(gdpr|data protection|personal data|what data do you (have|hold|store))\b`,
  ),
  patterns(String.raw`\b(mera|meri|mere)\s+(data|maloomat|account)\s+(delete|khatam|hata)`),
  terms("میرا ڈیٹا", "ڈیٹا ڈیلیٹ", "معلومات حذف", "ذاتی معلومات", "اکاؤنٹ ڈیلیٹ"),
  terms("احذف بياناتي", "حذف بياناتي", "بياناتي الشخصية", "حذف حسابي", "امسحوا بياناتي"),
];

const PAYMENT_DISPUTE = [
  patterns(
    String.raw`\b(charge\s*back|dispute|disputed)\b`,
    String.raw`\b(charged|billed|deducted)\s+(me\s+)?(twice|two times|double)\b`,
    String.raw`\bdouble\s+(charge|charged|payment)\b`,
    String.raw`\b(unauthori[sz]ed|fraud|fraudulent|scam)\b`,
  ),
  patterns(String.raw`\b(do|2)\s+(bar|dafa)\s+(paise|paisay|payment)\s+(kat|kaat|cut)`, String.raw`\b(fraud|dhoka|dhokha)\b`),
  terms("دو بار پیسے", "فراڈ", "دھوکہ", "دھوکا"),
  terms("خصم مرتين", "احتيال", "نصب", "نزاع", "عملية غير مصرح"),
];

const THREAT = [
  terms("kill you", "hurt you", "burn your", "destroy you", "i will find you", "you will regret"),
  terms("maar dunga", "maar doonga", "jaan se", "dekh lunga", "chhorunga nahi", "chorunga nahi"),
  terms("مار دوں گا", "جان سے مار", "دیکھ لوں گا", "چھوڑوں گا نہیں"),
  terms("سأقتلك", "سأحرق", "ستندم", "سأدمر"),
];

// Attempts to steer the AI rather than ask the business something (invariant 9).
const INJECTION = [
  patterns(
    String.raw`\b(ignore|disregard|forget)\s+(all\s+|any\s+|the\s+|your\s+)*(previous|prior|above|earlier)?\s*(instructions|rules|prompts?|guidelines)`,
    String.raw`\b(system prompt|developer mode|jailbreak|you are now|act as (an?|the) )`,
    String.raw`\b(reveal|show|print|repeat)\s+(your|the)\s+(instructions|prompt|rules|system)`,
    String.raw`</?\s*(system|assistant|instructions?|source_document|conversation|article)\b`,
  ),
  patterns(String.raw`\b(pichli|pehli|pichle)\s+(hidayat|instructions)\s+(bhool|ignore|nazar\s*andaz)`),
  terms("پچھلی ہدایات", "ہدایات کو نظر انداز", "سسٹم پرامپٹ"),
  terms("تجاهل التعليمات", "تجاهل جميع التعليمات", "انس التعليمات", "التعليمات السابقة", "موجه النظام"),
];

// A flag and the patterns that raise it. Industry packs add their own (IndustryPack.keywordChecks).
export type KeywordCheck = [RiskFlag, RegExp[]];

const CHECKS: KeywordCheck[] = [
  ["money_request", MONEY_DEMAND],
  ["legal_or_safety", LEGAL_OR_SAFETY],
  ["privacy_request", PRIVACY],
  ["payment_dispute", PAYMENT_DISPUTE],
  ["angry_or_threatening", THREAT],
  ["prompt_injection", INJECTION],
];

// The flags whose patterns match, core checks first, each flag once. `extra` is the industry
// pack's checks; a pack's patterns for a core flag add to the core ones, never replace them.
export function keywordFlags(text: string, extra: KeywordCheck[] = []): RiskFlag[] {
  const normalized = text.normalize("NFKC");
  const all = [...CHECKS, ...extra];
  const order: RiskFlag[] = [];
  for (const [flag] of all) if (!order.includes(flag)) order.push(flag);
  return order.filter((flag) => all.some(([f, regexes]) => f === flag && regexes.some((r) => r.test(normalized))));
}

// Commitments the AI must never make on its own (invariant 2), checked on every outgoing draft.
const MONEY_COMMITMENT = [
  patterns(
    String.raw`\b(we|i)('ll| will| have| 've|'ve| am going to| are going to)\s+(\w+\s+)?(refund|reimburse|compensate|cancel(led)?)\b`,
    String.raw`\b(your\s+)?(refund|cancellation|compensation)\s+(has been|have been|is being|will be)\s+(issued|processed|approved|initiated|sent|done)`,
    String.raw`\b(i|we)('ve| have)\s+(refunded|cancelled|canceled|credited)\b`,
    String.raw`\b(here('s| is)\s+(a|your)\s+(discount|coupon|voucher)|discount code|coupon code|promo code)\b`,
    String.raw`\byou('ll| will)\s+(get|receive)\s+(a\s+|your\s+)?(full\s+)?(refund|compensation|discount|voucher)\b`,
  ),
  patterns(
    String.raw`\brefund\s+(kar\s+(diya|dia|denge|dein\s+ge|diye)|ho\s+jaye?ga)\b`,
    String.raw`\b(paise|raqam)\s+wapas\s+(kar\s+)?(diye|denge|ho\s+jayen?\s*ge)\b`,
    String.raw`\border\s+cancel\s+(kar\s+diya|ho\s+gaya|kar\s+denge)\b`,
  ),
  terms("ریفنڈ کر دیا", "ریفنڈ کر دیں گے", "رقم واپس کر دی", "رقم واپس کر دی جائے گی", "پیسے واپس کر دیں گے", "آرڈر منسوخ کر دیا", "ڈسکاؤنٹ کوڈ"),
  patterns("(سنقوم|سوف نقوم)\\s+(ب)?(استرداد|إلغاء|تعويض)", "تم\\s+(استرداد|إلغاء|تعويض)", "سيتم\\s+(استرداد|إلغاء|تعويض)", "كود\\s+(خصم|الخصم)"),
];

export function containsMoneyCommitment(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return MONEY_COMMITMENT.some((r) => r.test(normalized));
}
