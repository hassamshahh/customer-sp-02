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

// Owner (operator) alert, for the person who runs the deployment: values = business name, what
// needs attention. Only created when OPERATOR_ALERT_WHATSAPP is set. Owner alerts otherwise go by
// email only, which a WhatsApp-only client may not have set up.
export const OWNER_ALERT_TEMPLATE = {
  name: "maton_owner_alert",
  language: "en",
  category: "utility",
  body: "Hello, the support automation for {{1}} needs attention: {{2}}. Please check it soon. Thank you.",
  examples: ["Example Shop", "The AI could not process 3 messages"],
  buttons: [],
} as const;

export const SYSTEM_TEMPLATES = [WHATSAPP_ALERT_TEMPLATE, COD_TEMPLATE, OWNER_ALERT_TEMPLATE] as const;

const SYSTEM_TEMPLATE_NAMES: ReadonlySet<string> = new Set(SYSTEM_TEMPLATES.map((t) => t.name));
export function isSystemTemplate(name: string): boolean {
  return SYSTEM_TEMPLATE_NAMES.has(name);
}

// At most this many staff numbers get a WhatsApp alert (each costs the client a Meta fee).
export const WHATSAPP_ALERT_MAX_NUMBERS = 10;

// Order and cart sync read this far back at most, so a long outage does not message week-old orders.
export const ORDER_SYNC_LOOKBACK_HOURS = 48;
