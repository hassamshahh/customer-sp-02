import type pg from "pg";
import { z } from "zod";
import type { Queryable } from "./client.ts";
import type { BusinessHours } from "../core/business-hours.ts";
import type { Mode } from "../core/policy.ts";
import { MODULES, type ModuleName } from "../config/client.ts";

// Client-editable runtime settings live in the `settings` table (one row per key), so the settings
// page and the CLI change behaviour without a redeploy. Fixed facts stay in client/config.ts.

const ModeSchema = z.enum(["shadow", "autopilot"]);
const BusinessHoursSchema = z.object({
  timezone: z.string(),
  days: z.array(z.number().int().min(0).max(6)),
  open: z.string(),
  close: z.string(),
});

export async function getSetting<T>(db: Queryable, key: string, schema: z.ZodType<T>, fallback: T): Promise<T> {
  const { rows } = await db.query<{ value: unknown }>("select value from settings where key = $1", [key]);
  if (rows.length === 0) return fallback;
  const parsed = schema.safeParse(rows[0]!.value);
  return parsed.success ? parsed.data : fallback;
}

export async function setSetting(db: Queryable, key: string, value: unknown): Promise<void> {
  await db.query(
    "insert into settings (key, value, updated_at) values ($1, $2, now()) on conflict (key) do update set value = excluded.value, updated_at = now()",
    [key, JSON.stringify(value)],
  );
}

// New deployments start in shadow mode (CLAUDE.md): AI suggests, a human sends, until the owner
// switches to autopilot.
export function getMode(db: Queryable): Promise<Mode> {
  return getSetting(db, "mode", ModeSchema, "shadow");
}

// Null means always open (the holding reply then names no return time).
export function getBusinessHours(db: Queryable): Promise<BusinessHours | null> {
  return getSetting<BusinessHours | null>(db, "business_hours", BusinessHoursSchema.nullable(), null);
}

// Which optional modules are switched on. A module must also be built into this deployment
// (client/config.ts `modules`); this is the runtime on/off within that.
export function getEnabledModules(db: Queryable): Promise<ModuleName[]> {
  return getSetting<ModuleName[]>(db, "modules", z.array(z.enum(MODULES)), []);
}

// Welcome menu (owner-written numbered menu). Stored under the 'welcome_menu' key; null when the
// client has not set one up.
import type { MenuSettings } from "../core/menu.ts";
const MenuOptionSchema = z.union([
  z.object({ label: z.string(), action: z.literal("text"), text: z.string() }),
  z.object({ label: z.string(), action: z.literal("article"), articleId: z.string() }),
  z.object({ label: z.string(), action: z.literal("handoff") }),
]);
const MenuSettingsSchema = z.object({
  enabled: z.boolean(),
  keywords: z.array(z.string()),
  intro: z.string(),
  options: z.array(MenuOptionSchema),
});
export function getMenuSettings(db: Queryable): Promise<MenuSettings | null> {
  return getSetting<MenuSettings | null>(db, "welcome_menu", MenuSettingsSchema.nullable(), null);
}
