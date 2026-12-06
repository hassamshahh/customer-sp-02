// The per-client configuration schema. The fixed facts about a business (name, languages, staff,
// which modules exist, how handoff works) live in client/config.ts and are validated against this
// at load. Things the client changes day to day (shadow/autopilot, business hours, welcome menu,
// which modules are switched on) live in the `settings` table instead, edited from the settings
// control panel in Slack — not here.
import { z } from "zod";
import { LANGUAGES } from "../core/types.ts";
import { INDUSTRIES, INDUSTRY_MODULES } from "../verticals/industries.ts";

export const MODULES = ["orders", "email", "cod", "broadcasts", "carts", "welcome_menu", "weekly_report", "slack_inbox", "crm_sync", "appointment_reminders"] as const;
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
  appointment_reminders: "Appointment reminders (24 h and 2 h)",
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

const HHMM = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "a time like 09:00");

// A doctor who takes appointments. Hours are the same on each working day (0 = Sunday … 6 = Saturday),
// in the client's timezone. calendarId: this doctor's Google calendar; leave it out to use the
// clinic's sharedCalendarId.
const Doctor = z
  .object({
    id: z.string().trim().regex(/^[a-z0-9-]{1,40}$/, "lowercase letters, digits and dashes, e.g. dr-ayesha"),
    name: z.string().trim().min(1),
    calendarId: z.string().trim().min(1).optional(),
    days: z.array(z.number().int().min(0).max(6)).min(1),
    open: HHMM,
    close: HHMM,
  })
  .refine((d) => d.open < d.close, { message: "close must be after open" });

// The clinic pack's settings (required when industry is "clinic").
const Clinic = z
  .object({
    // Sent, fixed and never model-written, to anyone whose message suggests an emergency.
    emergencyNumber: z.string().trim().min(2),
    sharedCalendarId: z.string().trim().min(1).optional(),
    doctors: z.array(Doctor).min(1),
    // Slot rules: length of an appointment, the gap kept after each, how soon and how far ahead a
    // patient may book, and how long an offer of times stays valid.
    slotMinutes: z.number().int().min(5).max(240).default(20),
    bufferMinutes: z.number().int().min(0).max(120).default(0),
    minNoticeMinutes: z.number().int().min(0).max(10_080).default(120),
    bookingDays: z.number().int().min(1).max(90).default(14),
    offerHours: z.number().int().min(1).max(72).default(24),
  })
  .refine((c) => c.sharedCalendarId || c.doctors.every((d) => d.calendarId), {
    message: "give each doctor a calendarId, or set sharedCalendarId",
  })
  .refine((c) => new Set(c.doctors.map((d) => d.id)).size === c.doctors.length, { message: "doctor ids must be unique" });
export type ClinicConfig = z.infer<typeof Clinic>;

export const ClientConfigSchema = z.object({
  // Shown to no customer; used in staff alerts, the weekly report and Slack.
  businessName: z.string().trim().min(1),
  // Which industry pack the support pipeline uses (src/verticals/): its intents, extra escalations,
  // prompts and live data. Defaults to e-commerce, the behaviour before industry packs existed.
  industry: z.enum(INDUSTRIES).default("ecommerce"),
  clinic: Clinic.optional(),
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
}).superRefine((c, ctx) => {
  if (c.industry === "clinic" && !c.clinic) {
    ctx.addIssue({ code: "custom", path: ["clinic"], message: 'industry "clinic" needs the clinic settings (emergencyNumber, doctors)' });
  }
  for (const m of c.modules) {
    if (!INDUSTRY_MODULES[c.industry].includes(m)) {
      ctx.addIssue({ code: "custom", path: ["modules"], message: `module ${m} is not available for industry ${c.industry}` });
    }
  }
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
