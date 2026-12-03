import { isUuid } from "../lib/uuid.ts";

// Cash-on-delivery confirmation: the pure rules. No I/O here, so every rule is tested.

export type StoreOrderInput = {
  externalId: string;
  orderNumber: string;
  customerName: string | null;
  phoneRaw: string | null;
  email: string | null;
  // Decimal string as the store's API returns it ("4500.00"), parsed without floats.
  total: string | null;
  currency: string | null;
  paymentMethods: string[];
  items: { name: string; quantity: number }[];
  placedAt: string;
  cancelled: boolean;
};

// "4,500.50" or "4500.5" -> 450050. Money never goes through a float (carried-over lesson).
export function toCents(amount: string | null | undefined): number | null {
  if (amount == null) return null;
  const text = String(amount).trim().replace(/,/g, "");
  const m = /^(-)?(\d+)(?:\.(\d{1,2})\d*)?$/.exec(text);
  if (!m) return null;
  const cents = Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0"));
  return m[1] ? -cents : cents;
}

export function formatMoney(cents: number | null, currency: string | null): string {
  if (cents === null) return "";
  const whole = Math.trunc(Math.abs(cents) / 100);
  const fraction = Math.abs(cents) % 100;
  const amount = `${whole.toLocaleString("en-US")}${fraction ? `.${String(fraction).padStart(2, "0")}` : ""}`;
  return `${cents < 0 ? "-" : ""}${currency ? `${currency} ` : ""}${amount}`;
}

// A store's phone field as a WhatsApp number: digits only, international. Local numbers ("0300
// 1234567", "3001234567") get the store's default country code. Null when it cannot be a number.
export function toWhatsAppNumber(raw: string | null | undefined, defaultCountryCode: string): string | null {
  if (!raw) return null;
  const text = raw.trim();
  let digits = text.replace(/[^\d]/g, "");
  if (!digits) return null;
  if (text.startsWith("+")) {
    // already international
  } else if (digits.startsWith("00")) {
    digits = digits.slice(2);
  } else if (digits.startsWith("0")) {
    digits = defaultCountryCode + digits.replace(/^0+/, "");
  } else if (digits.length <= 10) {
    digits = defaultCountryCode + digits;
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
}

export function isCodOrder(paymentMethods: string[], codGateways: string[]): boolean {
  const names = paymentMethods.map((m) => m.trim().toLowerCase()).filter(Boolean);
  const wanted = codGateways.map((g) => g.trim().toLowerCase()).filter(Boolean);
  // "cod" must match a whole word, or "Code Pay" would count as cash on delivery.
  return names.some((n) =>
    wanted.some((g) => (g.length <= 4 ? new RegExp(`(^|[^a-z])${g.replace(/[^a-z0-9]/g, "")}([^a-z]|$)`).test(n) : n.includes(g))),
  );
}

export function itemsSummary(items: { name: string; quantity: number }[], max = 120): string {
  const text = items
    .filter((i) => i.name.trim())
    .map((i) => `${i.quantity > 1 ? `${i.quantity}× ` : ""}${i.name.trim().replace(/\s+/g, " ")}`)
    .join(", ");
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

// ---------------------------------------------------------------------------------------------
// Buttons. The payload names the order and the action; the order id alone is not trusted: the
// tap must come from the number the order was sent to.
// ---------------------------------------------------------------------------------------------

export const COD_ACTIONS = ["confirm", "cancel", "talk"] as const;
export type CodAction = (typeof COD_ACTIONS)[number];

export function codPayload(orderId: string, action: CodAction): string {
  return `cod:${orderId}:${action}`;
}

export function parseCodPayload(payload: string | null | undefined): { orderId: string; action: CodAction } | null {
  const m = /^cod:([0-9a-f-]{36}):(confirm|cancel|talk)$/i.exec((payload ?? "").trim());
  if (!m || !isUuid(m[1]!.toLowerCase())) return null;
  return { orderId: m[1]!.toLowerCase(), action: m[2]!.toLowerCase() as CodAction };
}

// ---------------------------------------------------------------------------------------------
// Schedule.
// ---------------------------------------------------------------------------------------------

export type CodSchedule = { reminderHours: number; giveUpHours: number };
export type CodOrderState = {
  codStatus: string;
  placedAt: string;
  confirmationSentAt: string | null;
  reminderSentAt: string | null;
};

// What the sync job should do with an order now. Only "awaiting" orders move: a reply, a failure
// or a give-up ends it. An order never messaged by the time it would have been given up on is
// "expire": a confirmation a day after the purchase would only confuse the customer.
export function nextCodStep(o: CodOrderState, s: CodSchedule, now: Date): "send" | "remind" | "give_up" | "expire" | null {
  if (o.codStatus !== "awaiting") return null;
  if (!o.confirmationSentAt) {
    const age = (now.getTime() - new Date(o.placedAt).getTime()) / 3_600_000;
    return age >= s.giveUpHours ? "expire" : "send";
  }
  const hours = (now.getTime() - new Date(o.confirmationSentAt).getTime()) / 3_600_000;
  if (hours >= s.giveUpHours) return "give_up";
  if (s.reminderHours > 0 && !o.reminderSentAt && hours >= s.reminderHours) return "remind";
  return null;
}

// ---------------------------------------------------------------------------------------------
// What the customer reads. Fixed text, never model-written.
// ---------------------------------------------------------------------------------------------

export function codTemplateValues(o: { customerName: string | null; orderNumber: string; itemsSummary: string; totalCents: number | null; currency: string | null }, storeName: string): string[] {
  const first = (o.customerName ?? "").trim().split(/\s+/)[0] || "there";
  return [first, o.orderNumber, storeName, o.itemsSummary || "your items", formatMoney(o.totalCents, o.currency) || "as shown at checkout"];
}

const CONFIRMED: Record<string, (n: string) => string> = {
  en: (n) => `Thank you! Your order ${n} is confirmed. We'll send it soon.`,
  ur: (n) => `شکریہ! آپ کا آرڈر ${n} کنفرم ہو گیا ہے۔ ہم جلد بھیج دیں گے۔`,
  roman_ur: (n) => `Shukriya! Aap ka order ${n} confirm ho gaya hai. Hum jald bhej dein ge.`,
  ar: (n) => `شكرًا لك! تم تأكيد طلبك ${n}. سنرسله قريبًا.`,
};

const CANCEL_HOLD: Record<string, (n: string) => string> = {
  en: (n) => `We've passed your request about order ${n} to our team. They'll reply to you here shortly.`,
  ur: (n) => `آرڈر ${n} کے بارے میں آپ کی درخواست ہماری ٹیم کو بھیج دی گئی ہے۔ وہ جلد یہاں جواب دیں گے۔`,
  roman_ur: (n) => `Order ${n} ke baare mein aap ki request hamari team ko bhej di gayi hai. Woh jald yahan jawab dein ge.`,
  ar: (n) => `أرسلنا طلبك بخصوص الطلب ${n} إلى فريقنا. سيردون عليك هنا قريبًا.`,
};

function pick(map: Record<string, (n: string) => string>, language: string, orderNumber: string): string {
  const key = language.toLowerCase().split(/[_-]/)[0] ?? "en";
  return (map[language] ?? map[key] ?? map.en!)(orderNumber);
}

export function codConfirmedReply(language: string, orderNumber: string): string {
  return pick(CONFIRMED, language, orderNumber);
}

export function codCancelHoldingReply(language: string, orderNumber: string): string {
  return pick(CANCEL_HOLD, language, orderNumber);
}
