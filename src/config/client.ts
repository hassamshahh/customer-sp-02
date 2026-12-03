// The per-client configuration schema. The fixed facts about a business (name, languages, staff,
// which modules exist, how handoff works) live in client/config.ts and are validated against this
// at load. Things the client changes day to day (shadow/autopilot, business hours, welcome menu,
// which modules are switched on) live in the `settings` table instead, edited from the settings
// page — not here.
import { z } from "zod";
import { LANGUAGES } from "../core/types.ts";

export const MODULES = ["orders", "email", "cod", "broadcasts", "carts", "welcome_menu", "weekly_report"] as const;
export type ModuleName = (typeof MODULES)[number];

const StaffContact = z.object({
  name: z.string().trim().min(1),
  // E.164 for WhatsApp alerts, an address for email alerts; at least one is required.
  whatsapp: z.string().trim().min(1).optional(),
  email: z.string().trim().email().optional(),
}).refine((c) => c.whatsapp || c.email, { message: "each staff contact needs a whatsapp number or an email" });

export const ClientConfigSchema = z.object({
  // Shown to no customer; used in staff alerts, the weekly report and the settings page.
  businessName: z.string().trim().min(1),
  // Reply in the customer's language; this lists the ones this business supports.
  languages: z.array(z.enum(LANGUAGES)).min(1),
  timezone: z.string().trim().min(1), // IANA, e.g. "Asia/Karachi"
  // Stores often keep local numbers ("0300 1234567"); this country code (digits, no "+") makes them
  // WhatsApp numbers for COD confirmations and cart reminders.
  phoneCountryCode: z.string().trim().regex(/^[0-9]{1,4}$/).default("92"),

  // Who gets the handoff alert when a conversation needs a person.
  staff: z.array(StaffContact).min(1),

  // alert: staff get an alert and reply from wherever they like (works before Tech Provider).
  // coexistence: staff reply from the WhatsApp Business app; their replies pause the bot.
  handoff: z.enum(["alert", "coexistence"]),

  // The modules this deployment is built with. Whether each is *switched on* is a runtime setting.
  modules: z.array(z.enum(MODULES)).default([]),
});

export type ClientConfig = z.infer<typeof ClientConfigSchema>;

export function loadClientConfig(raw: unknown): ClientConfig {
  const parsed = ClientConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid client config: ${issues}`);
  }
  return parsed.data;
}
