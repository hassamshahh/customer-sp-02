import { z } from "zod";
import type { Queryable } from "../../db/client.ts";
import { getSetting, setSetting } from "../../db/settings.ts";
import { whatsappCredentials } from "./credentials.ts";
import { listTemplateStatuses, type TemplateStatus } from "./templates.ts";

// Whether a template is approved by Meta, so COD confirmations and cart reminders wait for approval
// instead of failing every order while Meta reviews. Meta's list is cached in `settings` for a
// while: the syncs run every few minutes and the answer rarely changes.

const CACHE_KEY = "whatsapp_template_status";
const CACHE_MINUTES = 30;

const CacheSchema = z.object({
  checkedAt: z.string(),
  templates: z.array(z.object({ name: z.string(), language: z.string(), status: z.string(), rejectedReason: z.string().nullable() })),
});

export type TemplateLister = () => Promise<{ ok: true; templates: TemplateStatus[] } | { ok: false; error: string }>;

function liveLister(): TemplateLister {
  return () => {
    const { wabaId, accessToken } = whatsappCredentials();
    if (!wabaId) return Promise.resolve({ ok: false as const, error: "WHATSAPP_WABA_ID is not set, so template approval cannot be checked." });
    return listTemplateStatuses({ wabaId, accessToken });
  };
}

// ready: true, or ready: false with a reason a person can act on.
export async function templateReady(
  db: Queryable,
  name: string,
  language: string,
  { list = liveLister(), now = new Date() }: { list?: TemplateLister; now?: Date } = {},
): Promise<{ ready: true } | { ready: false; reason: string }> {
  let cache = await getSetting(db, CACHE_KEY, CacheSchema.nullable(), null);
  const stale = !cache || now.getTime() - new Date(cache.checkedAt).getTime() > CACHE_MINUTES * 60_000;
  // A template not yet approved is re-checked every run until it is, so approval is noticed quickly.
  const cachedApproved = cache?.templates.some((t) => t.name === name && t.language === language && t.status === "approved");
  if (stale || !cachedApproved) {
    const result = await list();
    if (!result.ok) return { ready: false, reason: result.error };
    cache = { checkedAt: now.toISOString(), templates: result.templates };
    await setSetting(db, CACHE_KEY, cache);
  }
  const found = cache!.templates.find((t) => t.name === name && t.language === language);
  if (!found) return { ready: false, reason: `The WhatsApp template "${name}" (${language}) does not exist yet. Run npm run setup.` };
  if (found.status === "approved") return { ready: true };
  const why = found.rejectedReason ? ` (${found.rejectedReason})` : "";
  return { ready: false, reason: `The WhatsApp template "${name}" is ${found.status}${why}, not approved by Meta yet.` };
}
