// The per-client configuration schema. The fixed facts about a business (name, languages, staff,
// which modules exist, how handoff works) live in client/config.ts and are validated against this
// at load. Things the client changes day to day (shadow/autopilot, business hours, welcome menu,
// which modules are switched on) live in the `settings` table instead, edited from the settings
// control panel in Slack — not here.
import { z } from "zod";
import { LANGUAGES } from "../core/types.ts";
import { INDUSTRIES } from "../verticals/industries.ts";

export const MODULES = ["orders", "email", "cod", "broadcasts", "carts", "welcome_menu", "weekly_report", "slack_inbox", "crm_sync"] as const;
export type ModuleName = (typeof MODULES)[number];

// How each module is named to the client (Slack App Home, settings).
export const MODULE_LABELS: Record<ModuleName, string> = {
  orders: "Order lookup (Shopify)",
  email: "Email channel",
  cod: "COD order confirmation",
  broadcasts: "Broadcasts (STOP/JOIN + marketing)",
  carts: "Abandoned-cart reminders",
  welcome_menu: "Welcome menu",
  weekly_report: "Weekly email report",
  slack_inbox: "Slack inbox (handle conversations in Slack)",
  crm_sync: "CRM sync (HubSpot)",
};

const StaffContact = z.object({
  name: z.string().trim().min(1),
  // E.164 for WhatsApp alerts, an address for email alerts; at least one is required.
  whatsapp: z.string().trim().min(1).optional(),
  email: z.string().trim().email().optional(),
}).refine((c) => c.whatsapp || c.email, { message: "each staff contact needs a whatsapp number or an email" });

// A Slack channel id (C… public, G… private, as shown in the channel details), not its #name.
const SlackChannelId = z.string().trim().regex(/^[CG][A-Z0-9]{6,}$/, "a Slack channel id like C0123ABCD, not the #name");
// A Slack member id (U… or W…, from the person's profile → "Copy member ID"), not their @name.
const SlackUserId = z.string().trim().regex(/^[UW][A-Z0-9]{6,}$/, "a Slack member id like U0123ABCD, not the @name");

export const ClientConfigSchema = z.object({
  // Shown to no customer; used in staff alerts, the weekly report and Slack.
  businessName: z.string().trim().min(1),
  // Which industry pack the support pipeline uses (src/verticals/): its intents, extra escalations,
  // prompts and live data. Defaults to e-commerce, the behaviour before industry packs existed.
  industry: z.enum(INDUSTRIES).default("ecommerce"),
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

  // Slack inbox (module slack_inbox): handed-off conversations get a thread in channelId with
  // Take over / Send suggestion / Resolve, and staff replies in the thread go to the customer.
  // mirrorAll: every conversation also gets a live thread in feedChannelId.
  slackInbox: z
    .object({
      channelId: SlackChannelId,
      mirrorAll: z.boolean().default(false),
      feedChannelId: SlackChannelId.optional(),
    })
    .refine((s) => !s.mirrorAll || s.feedChannelId, { message: "mirrorAll needs feedChannelId" })
    .optional(),

  // Slack is the control panel (there is no website). The admin channel gets policy drafts to
  // approve, owner alerts, failed-delivery alerts and the weekly report. Only slackAdmins may change
  // settings, approve policies or send broadcasts; anyone in the channels can handle conversations.
  // Optional here so a half-filled config still loads; `npm run setup` refuses to run without them.
  slackAdminChannelId: SlackChannelId.optional(),
  slackAdmins: z.array(SlackUserId).default([]),

  // CRM sync (module crm_sync). Only HubSpot is built. sendTranscript: also send the conversation
  // text (off by default: name, contact details, intent, decision, reason label, AI summary and the
  // Slack link only). tagProperty: the HubSpot contact property (multiple checkboxes) tags go in.
  // tags: data, not code: each rule adds its tag when every condition it names matches.
  crm: z
    .object({
      provider: z.literal("hubspot").default("hubspot"),
      sendTranscript: z.boolean().default(false),
      tagProperty: z.string().trim().min(1).default("support_tags"),
      tags: z
        .array(
          z.object({
            tag: z.string().trim().min(1),
            decision: z.enum(["auto_reply", "draft", "escalate"]).optional(),
            intent: z.string().optional(),
            reason: z.string().optional(),
            newContact: z.boolean().optional(),
          }),
        )
        .default([]),
    })
    .optional(),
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
