import { normaliseKeyword } from "../core/menu.ts";

// STOP and JOIN for marketing messages. WhatsApp requires that people can stop offers from a
// business, and an ignored STOP is the fastest way to get a number restricted. Pure.

const STOP: Record<string, string[]> = {
  en: ["stop", "unsubscribe", "stop offers", "stop messages"],
  roman_ur: ["band karo", "band kro", "mat bhejo", "na bhejo"],
  ur: ["بند کرو", "بند کریں", "مت بھیجو"],
  ar: ["توقف", "إلغاء الاشتراك", "الغاء الاشتراك", "إيقاف"],
};

const JOIN: Record<string, string[]> = {
  en: ["join", "subscribe", "join offers"],
  roman_ur: ["shamil karo", "offers bhejo"],
  ur: ["شامل کریں"],
  ar: ["اشتراك", "اشترك"],
};

function match(table: Record<string, string[]>, message: string): string | null {
  const said = normaliseKeyword(message);
  if (!said) return null;
  for (const [language, words] of Object.entries(table)) {
    if (words.some((w) => normaliseKeyword(w) === said)) return language;
  }
  return null;
}

export function consentKeyword(message: string): { consent: "opted_out" | "opted_in"; language: string } | null {
  const stop = match(STOP, message);
  if (stop) return { consent: "opted_out", language: stop };
  const join = match(JOIN, message);
  return join ? { consent: "opted_in", language: join } : null;
}

const STOPPED: Record<string, string> = {
  en: "You won't receive offers from us any more. You can still message us any time. To get offers again, send JOIN.",
  roman_ur: "Aap ko ab hamari taraf se offers nahin aayein ge. Aap jab chahein hamein message kar sakte hain. Dobara offers ke liye JOIN bhejein.",
  ur: "اب آپ کو ہماری طرف سے آفرز نہیں آئیں گی۔ آپ جب چاہیں ہمیں میسج کر سکتے ہیں۔ دوبارہ آفرز کے لیے JOIN بھیجیں۔",
  ar: "لن تصلك عروضنا بعد الآن. يمكنك مراسلتنا في أي وقت. لتلقي العروض مجددًا أرسل JOIN.",
};

const JOINED: Record<string, string> = {
  en: "Thanks! You'll now get our offers here. Send STOP at any time to stop them.",
  roman_ur: "Shukriya! Ab aap ko hamare offers yahan milein ge. Band karne ke liye kabhi bhi STOP bhejein.",
  ur: "شکریہ! اب آپ کو ہماری آفرز یہاں ملیں گی۔ بند کرنے کے لیے کبھی بھی STOP بھیجیں۔",
  ar: "شكرًا! ستصلك عروضنا هنا. أرسل STOP في أي وقت لإيقافها.",
};

export function consentReply(consent: "opted_out" | "opted_in", language: string): string {
  const table = consent === "opted_out" ? STOPPED : JOINED;
  return table[language] ?? table.en!;
}
