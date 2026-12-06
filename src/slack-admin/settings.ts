import type { Queryable } from "../db/client.ts";
import { businessHoursProblem, type BusinessHours } from "../core/business-hours.ts";
import type { Mode } from "../core/policy.ts";
import { isSystemTemplate } from "../config/notifications.ts";
import type { ModuleName } from "../config/client.ts";
import {
  codSettingsProblem,
  getCartSettings,
  getCodSettings,
  getEnabledModules,
  setSetting,
  stampModuleActivation,
} from "../db/settings.ts";

// Writing the settings the control panel changes, into the same `settings` table the jobs read.
// Each returns field errors (shown next to the field in the Slack modal) or null when saved. The
// rules are the ones the settings website had.

export type FieldErrors = Record<string, string>;

export async function saveMode(db: Queryable, mode: string | null): Promise<FieldErrors | null> {
  if (mode !== "shadow" && mode !== "autopilot") return { mode: "Choose shadow or autopilot." };
  await setSetting(db, "mode", mode satisfies Mode);
  return null;
}

// Only modules built into this deployment can be switched on.
export async function saveModules(db: Queryable, selected: string[], built: readonly ModuleName[]): Promise<{ before: ModuleName[]; after: ModuleName[] }> {
  const after = built.filter((m) => selected.includes(m));
  const before = await getEnabledModules(db);
  await setSetting(db, "modules", after);
  // Switching COD or carts on only ever acts on orders and checkouts from now on.
  await stampModuleActivation(db, before, after);
  return { before, after };
}

export async function saveHours(
  db: Queryable,
  input: { tz: string; days: string[]; open: string; close: string },
): Promise<FieldErrors | null> {
  if (!input.tz) {
    await setSetting(db, "business_hours", null);
    return null;
  }
  const hours: BusinessHours = {
    timezone: input.tz,
    days: input.days.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n <= 6),
    open: input.open,
    close: input.close,
  };
  const problem = businessHoursProblem(hours);
  if (problem) return { [fieldFor(problem)]: problem };
  await setSetting(db, "business_hours", hours);
  return null;
}

// Put a business-hours problem next to the field it is about.
function fieldFor(problem: string): string {
  const p = problem.toLowerCase();
  if (p.includes("timezone") || p.includes("time zone")) return "tz";
  if (p.includes("day")) return "days";
  if (p.includes("clos")) return "close";
  return "open";
}

const hoursField = (v: string): number => (/^\d{1,3}$/.test(v.trim()) ? Number(v.trim()) : NaN);

export async function saveCod(db: Queryable, input: { reminderHours: string; giveUpHours: string; gateways: string }): Promise<FieldErrors | null> {
  const current = await getCodSettings(db);
  const next = {
    ...current,
    reminderHours: hoursField(input.reminderHours),
    giveUpHours: hoursField(input.giveUpHours),
    gateways: input.gateways.split(",").map((g) => g.trim()).filter(Boolean),
  };
  if (!next.gateways.length) return { gateways: "Name at least one payment method." };
  const problem = codSettingsProblem(next);
  if (problem) return { giveUpHours: problem };
  await setSetting(db, "cod", next);
  return null;
}

export async function saveCarts(
  db: Queryable,
  input: { delayHours: string; templateName: string; templateLanguage: string; variables: string },
): Promise<FieldErrors | null> {
  const delayHours = hoursField(input.delayHours);
  if (!(delayHours >= 1 && delayHours <= 48)) return { delayHours: "Remind after 1 to 48 hours." };
  const templateName = input.templateName.trim() || null;
  if (templateName && (!/^[a-z0-9_]{1,512}$/.test(templateName) || isSystemTemplate(templateName))) {
    return { templateName: "Give the name of one of your own approved marketing templates." };
  }
  const current = await getCartSettings(db);
  await setSetting(db, "carts", {
    ...current,
    delayHours,
    templateName,
    templateLanguage: input.templateLanguage.trim() || "en",
    variables: input.variables.split(/\r?\n/).map((v) => v.trim()).filter(Boolean),
  });
  return null;
}
