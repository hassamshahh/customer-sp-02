// WhatsApp templates the kit's own features send (business-started messages). Each must be created
// and approved on the client's WhatsApp Business Account before it can be used; `npm run setup`
// creates them. `examples` are the sample values Meta requires for every {{n}} at creation.

// Staff alert: one utility template, values = business name, why a person is needed, settings link.
// The AI summary is deliberately left out (a phone lock screen would show it).
export const WHATSAPP_ALERT_TEMPLATE = {
  name: "maton_team_alert",
  language: "en",
  category: "utility",
  body: "Hello, a customer conversation for {{1}} needs a person: {{2}}. Open to reply: {{3}} Thank you.",
  examples: ["Example Shop", "Customer asked for a refund", "https://support.example.com/"],
  buttons: [],
} as const;

// COD order confirmation: one utility template with three quick-reply buttons. Values = first name,
// order number, store name, items, total.
export const COD_TEMPLATE = {
  name: "maton_cod_confirm",
  language: "en",
  category: "utility",
  body: "Hello {{1}}, thank you for your order {{2}} from {{3}}: {{4}}. Total {{5}}, cash on delivery. Please confirm your order so we can send it.",
  examples: ["Ayesha", "#1041", "Example Shop", "2× Lawn suit", "PKR 4,500"],
  buttons: ["Confirm order", "Cancel order", "Talk to us"],
} as const;

// Owner alert, when the system itself needs attention (sent to OPERATOR_ALERT_WHATSAPP, or to the
// staff's numbers when no operator is set): values = business name, what needs attention.
export const OWNER_ALERT_TEMPLATE = {
  name: "maton_owner_alert",
  language: "en",
  category: "utility",
  body: "Hello, the support automation for {{1}} needs attention: {{2}}. Please check it soon. Thank you.",
  examples: ["Example Shop", "The AI could not process 3 messages"],
  buttons: [],
} as const;

// Appointment reminders (clinic pack, module appointment_reminders): 24 hours and 2 hours before,
// with Confirm / Reschedule / Cancel quick replies. Values = patient name, clinic, doctor, time.
// No clinical content: only who, where and when.
export const APPOINTMENT_REMINDER_24H_TEMPLATE = {
  name: "maton_appt_reminder_24h",
  language: "en",
  category: "utility",
  body: "Hello {{1}}, this is a reminder of your appointment at {{2}} with {{3}} on {{4}}. Please confirm, or choose to reschedule or cancel.",
  examples: ["Ayesha", "Example Clinic", "Dr Sana Malik", "Tue 9 Dec 10:00"],
  buttons: ["Confirm", "Reschedule", "Cancel"],
} as const;

export const APPOINTMENT_REMINDER_2H_TEMPLATE = {
  name: "maton_appt_reminder_2h",
  language: "en",
  category: "utility",
  body: "Hello {{1}}, your appointment at {{2}} with {{3}} is coming up at {{4}}. Please confirm, or choose to reschedule or cancel.",
  examples: ["Ayesha", "Example Clinic", "Dr Sana Malik", "Tue 9 Dec 10:00"],
  buttons: ["Confirm", "Reschedule", "Cancel"],
} as const;

export const SYSTEM_TEMPLATES = [
  WHATSAPP_ALERT_TEMPLATE,
  COD_TEMPLATE,
  OWNER_ALERT_TEMPLATE,
  APPOINTMENT_REMINDER_24H_TEMPLATE,
  APPOINTMENT_REMINDER_2H_TEMPLATE,
] as const;

const SYSTEM_TEMPLATE_NAMES: ReadonlySet<string> = new Set(SYSTEM_TEMPLATES.map((t) => t.name));
export function isSystemTemplate(name: string): boolean {
  return SYSTEM_TEMPLATE_NAMES.has(name);
}

// At most this many staff numbers get a WhatsApp alert (each costs the client a Meta fee).
export const WHATSAPP_ALERT_MAX_NUMBERS = 10;

// Order and cart sync read this far back at most, so a long outage does not message week-old orders.
export const ORDER_SYNC_LOOKBACK_HOURS = 48;
