// Fixed, human-written messages. Used where a reply has no policy facts to cite, so no model text
// is sent (invariant 1).
import type { NextOpening } from "./business-hours";
import type { Language } from "./types";

const GREETING_REPLY: Record<Language, string> = {
  en: "Hello! How can we help you today?",
  ur: "السلام علیکم! ہم آپ کی کیا مدد کر سکتے ہیں؟",
  roman_ur: "Assalam o Alaikum! Hum aap ki kya madad kar sakte hain?",
  ar: "مرحباً! كيف يمكننا مساعدتك اليوم؟",
  other: "Hello! How can we help you today?",
};

const THANKS_REPLY: Record<Language, string> = {
  en: "You're welcome! Let us know if there's anything else we can help with.",
  ur: "آپ کا شکریہ! اگر کسی اور چیز میں مدد چاہیے تو بتائیں۔",
  roman_ur: "Aap ka shukriya! Agar kisi aur cheez mein madad chahiye to batayein.",
  ar: "على الرحب والسعة! أخبرنا إذا احتجت أي مساعدة أخرى.",
  other: "You're welcome! Let us know if there's anything else we can help with.",
};

const HOLDING_REPLY: Record<Language, string> = {
  en: "Thanks for your message. A member of our team will reply to you shortly.",
  ur: "آپ کے پیغام کا شکریہ۔ ہماری ٹیم کا ایک رکن جلد آپ کو جواب دے گا۔",
  roman_ur: "Aap ke message ka shukriya. Hamari team ka ek member jald aap ko jawab dega.",
  ar: "شكراً لرسالتك. سيرد عليك أحد أعضاء فريقنا قريباً.",
  other: "Thanks for your message. A member of our team will reply to you shortly.",
};

const THANKS_PATTERN =
  /(?<![\p{L}])(thanks|thank you|thx|shukriya|shukria|shukran|jazakallah|jazak allah|شکریہ|شكرا|شكراً|جزاك الله|جزاکم اللہ)(?![\p{L}])/iu;

export function greetingReply(language: Language, lastCustomerMessage: string): string {
  return THANKS_PATTERN.test(lastCustomerMessage) ? THANKS_REPLY[language] : GREETING_REPLY[language];
}

// Outside business hours the holding reply says when the team is back. Only the time and day from
// the workspace's own settings vary; the words are fixed.
const DAY_NAME: Record<"en" | "ur" | "roman_ur" | "ar", string[]> = {
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  ur: ["اتوار", "پیر", "منگل", "بدھ", "جمعرات", "جمعہ", "ہفتہ"],
  roman_ur: ["Itwar", "Peer", "Mangal", "Budh", "Jumeraat", "Jumma", "Hafta"],
  ar: ["الأحد", "الاثنين", "الثلاثاء", "الأربعاء", "الخميس", "الجمعة", "السبت"],
};

function whenText(language: "en" | "ur" | "roman_ur" | "ar", next: NextOpening): string {
  const day = DAY_NAME[language][next.weekday] ?? "";
  switch (language) {
    case "en":
      return next.when === "today" ? "today" : next.when === "tomorrow" ? "tomorrow" : `on ${day}`;
    case "ur":
      return next.when === "today" ? "آج" : next.when === "tomorrow" ? "کل" : `${day} کو`;
    case "roman_ur":
      return next.when === "today" ? "aaj" : next.when === "tomorrow" ? "kal" : `${day} ko`;
    case "ar":
      return next.when === "today" ? "اليوم" : next.when === "tomorrow" ? "غداً" : `يوم ${day}`;
  }
}

function afterHoursReply(language: Language, next: NextOpening): string {
  const lang = language === "other" ? "en" : language;
  const when = whenText(lang, next);
  switch (lang) {
    case "en":
      return `Thanks for your message. Our team is offline right now and will reply ${when} from ${next.time}.`;
    case "ur":
      return `آپ کے پیغام کا شکریہ۔ ہماری ٹیم اس وقت دستیاب نہیں ہے اور ${when} ${next.time} بجے سے جواب دے گی۔`;
    case "roman_ur":
      return `Aap ke message ka shukriya. Hamari team abhi online nahi hai aur ${when} ${next.time} baje se jawab degi.`;
    case "ar":
      return `شكراً لرسالتك. فريقنا غير متاح الآن وسيرد عليك ${when} ابتداءً من الساعة ${next.time}.`;
  }
}

export function holdingReply(language: Language, afterHours: NextOpening | null = null): string {
  return afterHours ? afterHoursReply(language, afterHours) : HOLDING_REPLY[language];
}
