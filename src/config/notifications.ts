// WhatsApp templates the kit's own features send (business-started messages). Each must be created
// and approved on the client's WhatsApp Business Account before it can be used.

// Staff alert: one utility template, values = business name, why a person is needed, settings link.
// The AI summary is deliberately left out (a phone lock screen would show it).
export const WHATSAPP_ALERT_TEMPLATE = {
  name: "maton_team_alert",
  language: "en",
  category: "utility",
  body: "Hello, a customer conversation for {{1}} needs a person: {{2}}. Open to reply: {{3}} Thank you.",
} as const;

// COD order confirmation: one utility template with three quick-reply buttons (phase 6).
export const COD_TEMPLATE = {
  name: "maton_cod_confirm",
  language: "en",
  category: "utility",
  body: "Hello {{1}}, thank you for your order {{2}} from {{3}}: {{4}}. Total {{5}}, cash on delivery. Please confirm your order so we can send it.",
  buttons: ["Confirm order", "Cancel order", "Talk to us"],
} as const;

const SYSTEM_TEMPLATE_NAMES: ReadonlySet<string> = new Set([WHATSAPP_ALERT_TEMPLATE.name, COD_TEMPLATE.name]);
export function isSystemTemplate(name: string): boolean {
  return SYSTEM_TEMPLATE_NAMES.has(name);
}

// At most this many staff numbers get a WhatsApp alert (each costs the client a Meta fee).
export const WHATSAPP_ALERT_MAX_NUMBERS = 10;
