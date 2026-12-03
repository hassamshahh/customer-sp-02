import { WHATSAPP_LIMITS } from "../../config/channels.ts";

// WhatsApp message templates: the only way a business may write first, or after the 24-hour reply
// window. They live on the client's WhatsApp Business Account and Meta reviews each one.
// https://developers.facebook.com/docs/whatsapp/business-management-api/message-templates

export const TEMPLATE_CATEGORIES = ["utility", "marketing", "authentication"] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

// Meta's limits, from the template docs.
export const TEMPLATE_LIMITS = { bodyMaxChars: 1024, buttonMaxChars: 25, quickRepliesMax: 3, variableMaxChars: 1000 };

const VARIABLE = /\{\{(\d+)\}\}/g;

// The highest {{n}} in a body. Meta numbers placeholders from 1 with no gaps, which
// validateTemplateDraft enforces, so this is also how many values a send must supply.
export function countVariables(body: string): number {
  let max = 0;
  for (const m of body.matchAll(VARIABLE)) max = Math.max(max, Number(m[1]));
  return max;
}

export type TemplateDraft = {
  name: string;
  language: string;
  category: TemplateCategory;
  body: string;
  // One example value per {{n}}; Meta rejects a template with variables but no examples.
  examples: string[];
  buttons: string[];
};

// Catches what Meta would reject, before a call that takes a day to come back "rejected".
export function validateTemplateDraft(d: TemplateDraft): string | null {
  if (!/^[a-z0-9_]{1,512}$/.test(d.name)) return "The template name may only use lower-case letters, numbers and underscores.";
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(d.language)) return "Choose a language code such as en, ur or ar.";
  const body = d.body.trim();
  if (!body) return "Write the message.";
  if (body.length > TEMPLATE_LIMITS.bodyMaxChars) return `The message can be at most ${TEMPLATE_LIMITS.bodyMaxChars} characters.`;
  const numbers = [...body.matchAll(VARIABLE)].map((m) => Number(m[1]));
  const count = countVariables(body);
  for (let n = 1; n <= count; n++) {
    if (!numbers.includes(n)) return `Placeholders must be numbered {{1}}, {{2}} and so on without gaps; {{${n}}} is missing.`;
  }
  // Meta rejects a body that starts or ends with a placeholder.
  if (/^\{\{\d+\}\}/.test(body) || /\{\{\d+\}\}[.!?]?$/.test(body)) {
    return "The message cannot start or end with a placeholder. Add a few words before or after it.";
  }
  if (d.examples.length !== count || d.examples.some((e) => !e.trim())) return "Give an example value for every placeholder.";
  if (d.buttons.length > TEMPLATE_LIMITS.quickRepliesMax) return `At most ${TEMPLATE_LIMITS.quickRepliesMax} buttons.`;
  if (d.buttons.some((b) => !b.trim() || b.trim().length > TEMPLATE_LIMITS.buttonMaxChars)) {
    return `Button labels must be 1 to ${TEMPLATE_LIMITS.buttonMaxChars} characters.`;
  }
  return null;
}

export function createTemplatePayload(d: TemplateDraft) {
  const components: Record<string, unknown>[] = [
    {
      type: "BODY",
      text: d.body.trim(),
      ...(d.examples.length ? { example: { body_text: [d.examples.map((e) => e.trim())] } } : {}),
    },
  ];
  if (d.buttons.length) {
    components.push({ type: "BUTTONS", buttons: d.buttons.map((text) => ({ type: "QUICK_REPLY", text: text.trim() })) });
  }
  return { name: d.name, language: d.language, category: d.category.toUpperCase(), components };
}

// Meta's live wording when the name and language are taken is "There is already English content for
// this template" (October 2026), not the "already exists" its docs suggest.
export function isDuplicateTemplateError(error: string): boolean {
  return /already exists|already .* content for this template|duplicate/i.test(error);
}

// A template parameter may not contain new lines, tabs or more than four spaces in a row, and has a
// length limit; anything else Meta refuses the whole message for.
export function templateValue(text: string): string {
  const flat = text.replace(/[\r\n\t]+/g, " ").replace(/ {2,}/g, " ").trim();
  return flat.length <= TEMPLATE_LIMITS.variableMaxChars ? flat : `${flat.slice(0, TEMPLATE_LIMITS.variableMaxChars - 1)}…`;
}

// ---------------------------------------------------------------------------------------------
// Calls to Meta's Business Management API. Each takes fetch so tests can stand in for the network.
// ---------------------------------------------------------------------------------------------

type Credentials = { wabaId: string; accessToken: string };
type GraphResult<T> = { ok: true; body: T } | { ok: false; detail: string };

function graph(path: string): string {
  return `https://graph.facebook.com/${WHATSAPP_LIMITS.graphApiVersion}/${path}`;
}

async function call<T>(fetchImpl: typeof fetch, url: string, init: RequestInit): Promise<GraphResult<T>> {
  let response: Response;
  try {
    response = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch (error) {
    return { ok: false, detail: `request failed: ${(error as Error).message}` };
  }
  const body = (await response.json().catch(() => ({}))) as T & { error?: { message?: string; code?: number } };
  if (!response.ok || body.error) {
    return { ok: false, detail: `${body.error?.message ?? "no message"} (HTTP ${response.status}, code ${body.error?.code ?? "none"})` };
  }
  return { ok: true, body };
}

export type TemplateStatus = { name: string; language: string; status: string; rejectedReason: string | null };

// Every template on the account with its review status (approved, pending, rejected, paused…).
export async function listTemplateStatuses(
  c: Credentials,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; templates: TemplateStatus[] } | { ok: false; error: string }> {
  const templates: TemplateStatus[] = [];
  let url: string | undefined = graph(`${encodeURIComponent(c.wabaId)}/message_templates?fields=name,language,status,rejected_reason&limit=100`);
  // Following Meta's paging, with a cap so a misbehaving cursor cannot loop forever.
  for (let page = 0; url && page < 20; page++) {
    const result: GraphResult<{
      data?: { name?: string; language?: string; status?: string; rejected_reason?: string }[];
      paging?: { next?: string };
    }> = await call(fetchImpl, url, { headers: { Authorization: `Bearer ${c.accessToken}` } });
    if (!result.ok) return { ok: false, error: `Meta would not list the templates: ${result.detail}` };
    for (const t of result.body.data ?? []) {
      if (!t.name || !t.language) continue;
      const reason = (t.rejected_reason ?? "").trim();
      templates.push({
        name: t.name,
        language: t.language,
        status: (t.status ?? "unknown").toLowerCase(),
        rejectedReason: reason && reason.toUpperCase() !== "NONE" ? reason : null,
      });
    }
    url = result.body.paging?.next;
  }
  return { ok: true, templates };
}

export async function createTemplate(
  c: Credentials,
  d: TemplateDraft,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; id: string; status: string } | { ok: false; error: string }> {
  const invalid = validateTemplateDraft(d);
  if (invalid) return { ok: false, error: invalid };
  const result = await call<{ id?: string; status?: string }>(fetchImpl, graph(`${encodeURIComponent(c.wabaId)}/message_templates`), {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.accessToken}` },
    body: JSON.stringify(createTemplatePayload(d)),
  });
  if (!result.ok) return { ok: false, error: `Meta refused the template: ${result.detail}` };
  return { ok: true, id: result.body.id ?? "", status: (result.body.status ?? "pending").toLowerCase() };
}

// Subscribes our Meta app to the WhatsApp Business Account's webhooks, so messages on its numbers
// reach the callback URL configured on the app. Idempotent on Meta's side.
export async function subscribeAppToWaba(c: Credentials, fetchImpl: typeof fetch = fetch): Promise<{ ok: true } | { ok: false; error: string }> {
  const result = await call<{ success?: boolean }>(fetchImpl, graph(`${encodeURIComponent(c.wabaId)}/subscribed_apps`), {
    method: "POST",
    headers: { Authorization: `Bearer ${c.accessToken}` },
  });
  if (!result.ok) return { ok: false, error: `Meta refused the webhook subscription: ${result.detail}` };
  return result.body.success === false ? { ok: false, error: "Meta did not confirm the webhook subscription." } : { ok: true };
}
