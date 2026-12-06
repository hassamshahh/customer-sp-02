// Every fixed message the clinic pack sends a patient, in the four supported languages. None of it
// is model-written: the emergency message, offers of times and booking confirmations are exactly
// these words. "other" gets English.
import type { Language } from "../../core/types.ts";

type Lang = "en" | "ur" | "roman_ur" | "ar";
const pick = (language: Language): Lang => (language === "other" ? "en" : language);

// When the classifier could not run, a best guess from the script: enough to choose the language of
// the emergency message.
export function guessLanguage(text: string): Language {
  if (/[ٹڈڑںےکگپچ]/.test(text)) return "ur";
  if (/[؀-ۿ]/.test(text)) return "ar";
  return "en";
}

export function emergencyReply(language: Language, emergencyNumber: string): string {
  return {
    en: `If this is an emergency, please call ${emergencyNumber} now or go to the nearest emergency department. We have alerted our team, and someone will contact you as soon as possible.`,
    ur: `اگر یہ ایمرجنسی ہے تو براہِ کرم ابھی ${emergencyNumber} پر کال کریں یا قریبی ایمرجنسی میں جائیں۔ ہم نے اپنی ٹیم کو اطلاع دے دی ہے، کوئی جلد از جلد آپ سے رابطہ کرے گا۔`,
    roman_ur: `Agar yeh emergency hai to barah-e-karam abhi ${emergencyNumber} par call karein ya qareebi emergency mein jayein. Hum ne apni team ko bata diya hai, koi jald az jald aap se rabta karega.`,
    ar: `إذا كانت هذه حالة طارئة، يرجى الاتصال بالرقم ${emergencyNumber} الآن أو التوجه إلى أقرب قسم طوارئ. لقد أبلغنا فريقنا، وسيتواصل معك أحدهم في أقرب وقت ممكن.`,
  }[pick(language)];
}

// lines: "1. Tue 9 Dec 10:00, Dr Ayesha Khan"
export function offerReply(language: Language, lines: string[]): string {
  const list = lines.join("\n");
  return {
    en: `These times are free:\n${list}\n\nTap a time to book it (on email, reply with its number). Nothing is booked until you choose. For another day, just tell us which.`,
    ur: `یہ اوقات دستیاب ہیں:\n${list}\n\nبک کرنے کے لیے وقت پر ٹیپ کریں (ای میل پر اس کا نمبر لکھ کر جواب دیں)۔ آپ کے انتخاب تک کچھ بک نہیں ہوگا۔ کسی اور دن کے لیے بتا دیں۔`,
    roman_ur: `Yeh waqt khaali hain:\n${list}\n\nBook karne ke liye waqt par tap karein (email par uska number likh kar jawab dein). Aap ke chunne tak kuch book nahi hoga. Kisi aur din ke liye bata dein.`,
    ar: `هذه المواعيد متاحة:\n${list}\n\nاضغط على الموعد لحجزه (في البريد الإلكتروني، رد برقمه). لن يتم حجز أي شيء حتى تختار. لموعد في يوم آخر، أخبرنا باليوم.`,
  }[pick(language)];
}

export function rescheduleReply(language: Language, current: string, lines: string[]): string {
  const list = lines.length ? `\n${lines.join("\n")}\n` : "\n";
  return {
    en: `Your appointment is ${current}. Choose an option:${list}\nTap your choice (on email, reply with its number). Nothing changes until you choose.`,
    ur: `آپ کی اپائنٹمنٹ ${current} ہے۔ ایک انتخاب کریں:${list}\nاپنا انتخاب ٹیپ کریں (ای میل پر اس کا نمبر لکھ کر جواب دیں)۔ آپ کے انتخاب تک کچھ نہیں بدلے گا۔`,
    roman_ur: `Aap ki appointment ${current} hai. Ek option chunein:${list}\nApna intikhab tap karein (email par uska number likh kar jawab dein). Aap ke chunne tak kuch nahi badlega.`,
    ar: `موعدك ${current}. اختر أحد الخيارات:${list}\nاضغط على اختيارك (في البريد الإلكتروني، رد برقمه). لن يتغير شيء حتى تختار.`,
  }[pick(language)];
}

export function bookedReply(language: Language, when: string, doctor: string): string {
  return {
    en: `Booked: ${when} with ${doctor}. We'll send a reminder before your appointment.`,
    ur: `بک ہو گئی: ${when}، ${doctor} کے ساتھ۔ ہم اپائنٹمنٹ سے پہلے یاد دہانی بھیجیں گے۔`,
    roman_ur: `Book ho gayi: ${when}, ${doctor} ke saath. Hum appointment se pehle reminder bhejenge.`,
    ar: `تم الحجز: ${when} مع ${doctor}. سنرسل لك تذكيرًا قبل موعدك.`,
  }[pick(language)];
}

export function rescheduledReply(language: Language, when: string, doctor: string): string {
  return {
    en: `Done: your appointment is now ${when} with ${doctor}.`,
    ur: `ہو گیا: آپ کی اپائنٹمنٹ اب ${when}، ${doctor} کے ساتھ ہے۔`,
    roman_ur: `Ho gaya: aap ki appointment ab ${when}, ${doctor} ke saath hai.`,
    ar: `تم: موعدك الآن ${when} مع ${doctor}.`,
  }[pick(language)];
}

export function cancelledReply(language: Language, when: string): string {
  return {
    en: `Your appointment on ${when} is cancelled. Message us any time to book another.`,
    ur: `${when} والی آپ کی اپائنٹمنٹ منسوخ ہو گئی ہے۔ نئی اپائنٹمنٹ کے لیے کبھی بھی پیغام بھیجیں۔`,
    roman_ur: `${when} wali aap ki appointment cancel ho gayi hai. Nayi appointment ke liye kabhi bhi message karein.`,
    ar: `تم إلغاء موعدك في ${when}. راسلنا في أي وقت لحجز موعد آخر.`,
  }[pick(language)];
}

export function attendanceConfirmedReply(language: Language, when: string): string {
  return {
    en: `Thank you, see you on ${when}.`,
    ur: `شکریہ، ${when} کو ملاقات ہوگی۔`,
    roman_ur: `Shukriya, ${when} ko mulaqat hogi.`,
    ar: `شكرًا لك، نراك في ${when}.`,
  }[pick(language)];
}

export function slotTakenReply(language: Language): string {
  return {
    en: "Sorry, that time is no longer free. Tell us which day suits you and we'll offer new times.",
    ur: "معذرت، یہ وقت اب دستیاب نہیں۔ بتائیں کون سا دن مناسب ہے، ہم نئے اوقات بتائیں گے۔",
    roman_ur: "Maazrat, yeh waqt ab khaali nahi. Batayein kaunsa din theek hai, hum naye waqt batayenge.",
    ar: "عذرًا، هذا الموعد لم يعد متاحًا. أخبرنا باليوم المناسب لك وسنعرض مواعيد جديدة.",
  }[pick(language)];
}

export function offerExpiredReply(language: Language): string {
  return {
    en: "Those times have expired. Tell us which day suits you and we'll offer new ones.",
    ur: "یہ اوقات اب پرانے ہو گئے ہیں۔ بتائیں کون سا دن مناسب ہے، ہم نئے اوقات بتائیں گے۔",
    roman_ur: "Yeh waqt ab purane ho gaye hain. Batayein kaunsa din theek hai, hum naye waqt batayenge.",
    ar: "انتهت صلاحية هذه المواعيد. أخبرنا باليوم المناسب لك وسنعرض مواعيد جديدة.",
  }[pick(language)];
}

// At most 20 characters (a WhatsApp button title).
export function cancelButtonTitle(language: Language): string {
  return { en: "Cancel appointment", ur: "اپائنٹمنٹ منسوخ کریں", roman_ur: "Appointment cancel", ar: "إلغاء الموعد" }[pick(language)];
}
