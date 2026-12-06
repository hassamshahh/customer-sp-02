// The industries this engine has a pack for. `industry` in client/config.ts picks one; it defaults
// to "ecommerce" so a config written before industry packs keeps working unchanged. Plain data
// with no imports, so the config schema can use it without an import cycle.
export const INDUSTRIES = ["ecommerce", "clinic"] as const;
export type Industry = (typeof INDUSTRIES)[number];

// The modules that make sense for each industry; the config refuses the others (a clinic has no
// store orders, COD or carts; a shop has no appointments).
export const INDUSTRY_MODULES: Record<Industry, readonly string[]> = {
  ecommerce: ["orders", "email", "cod", "broadcasts", "carts", "welcome_menu", "weekly_report", "slack_inbox", "crm_sync"],
  clinic: ["email", "broadcasts", "welcome_menu", "weekly_report", "slack_inbox", "crm_sync", "appointment_reminders"],
};
