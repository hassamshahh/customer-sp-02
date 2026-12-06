import { z } from "zod";
import { PermanentCrmError, TransientCrmError, type CrmContact, type CrmConversationEntry, type CrmSync } from "../../core/types.ts";

// HubSpot over fetch with a private app token (scopes: crm.objects.contacts.read and .write). Every
// response is validated. 429 and 5xx (and network failures) are transient; other 4xx are permanent
// (a wrong token, a missing scope or property) and go to the owner alerts instead of retrying.

const TIMEOUT_MS = 15_000;
// HubSpot's own association type: note → contact.
const NOTE_TO_CONTACT = 202;

const ObjectResponse = z.object({ id: z.string(), properties: z.record(z.string(), z.string().nullable()).optional() }).loose();
const SearchResponse = z.object({ total: z.number().optional(), results: z.array(ObjectResponse) }).loose();

export class HubSpotCrm implements CrmSync {
  constructor(
    private readonly token: string,
    private readonly tagProperty = "support_tags",
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly baseUrl = "https://api.hubapi.com",
  ) {}

  private async call<T extends z.ZodTypeAny>(method: string, path: string, body: unknown, schema: T): Promise<z.infer<T>> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new TransientCrmError(`HubSpot could not be reached: ${(error as Error).message}`);
    }
    if (res.status === 429) {
      const after = Number(res.headers.get("retry-after"));
      throw new TransientCrmError("HubSpot is rate limiting us", Number.isFinite(after) ? after : null);
    }
    if (res.status >= 500) throw new TransientCrmError(`HubSpot answered HTTP ${res.status}`);
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const message = (json as { message?: unknown } | null)?.message;
      const hint = res.status === 401 ? " (HUBSPOT_ACCESS_TOKEN is wrong or revoked)" : res.status === 403 ? " (the private app lacks a scope)" : "";
      throw new PermanentCrmError(`HubSpot refused ${method} ${path.split("?")[0]}: HTTP ${res.status}${hint}${typeof message === "string" ? `: ${message.slice(0, 200)}` : ""}`);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) throw new PermanentCrmError(`HubSpot returned an unexpected response to ${method} ${path.split("?")[0]}`);
    return parsed.data;
  }

  private async findBy(property: "phone" | "email", value: string): Promise<string | null> {
    const r = await this.call(
      "POST",
      "/crm/v3/objects/contacts/search",
      { filterGroups: [{ filters: [{ propertyName: property, operator: "EQ", value }] }], properties: ["email", "phone"], limit: 1 },
      SearchResponse,
    );
    return r.results[0]?.id ?? null;
  }

  async upsertContact(contact: CrmContact, knownId?: string | null): Promise<{ id: string; created: boolean }> {
    const properties = contactProperties(contact);
    // The id stored from an earlier sync first; then phone, then email, so a retry never creates a second contact.
    let id = knownId ?? null;
    if (!id && contact.phone) id = await this.findBy("phone", contact.phone);
    if (!id && contact.email) id = await this.findBy("email", contact.email);
    if (id) {
      await this.call("PATCH", `/crm/v3/objects/contacts/${encodeURIComponent(id)}`, { properties }, ObjectResponse);
      return { id, created: false };
    }
    const r = await this.call("POST", "/crm/v3/objects/contacts", { properties }, ObjectResponse);
    return { id: r.id, created: true };
  }

  async logConversation(contactId: string, entry: CrmConversationEntry): Promise<{ id: string }> {
    const r = await this.call(
      "POST",
      "/crm/v3/objects/notes",
      {
        properties: { hs_timestamp: entry.at, hs_note_body: noteBody(entry) },
        associations: [{ to: { id: contactId }, types: [{ associationCategory: "HUBSPOT_DEFINED", associationTypeId: NOTE_TO_CONTACT }] }],
      },
      ObjectResponse,
    );
    return { id: r.id };
  }

  async setTags(contactId: string, tags: string[]): Promise<void> {
    if (!tags.length) return;
    const path = `/crm/v3/objects/contacts/${encodeURIComponent(contactId)}`;
    const current = await this.call("GET", `${path}?properties=${encodeURIComponent(this.tagProperty)}`, undefined, ObjectResponse);
    const existing = (current.properties?.[this.tagProperty] ?? "").split(";").filter(Boolean);
    const merged = [...new Set([...existing, ...tags])];
    if (merged.length === existing.length) return;
    await this.call("PATCH", path, { properties: { [this.tagProperty]: merged.join(";") } }, ObjectResponse);
  }

  async ping(): Promise<void> {
    await this.call("GET", "/crm/v3/objects/contacts?limit=1", undefined, z.object({}).loose());
  }
}

export function contactProperties(c: CrmContact): Record<string, string> {
  const out: Record<string, string> = {};
  if (c.name) {
    const [first, ...rest] = c.name.trim().split(/\s+/);
    out.firstname = first ?? "";
    if (rest.length) out.lastname = rest.join(" ");
  }
  if (c.phone) out.phone = c.phone;
  if (c.email) out.email = c.email;
  return out;
}

const DECISION_TEXT: Record<CrmConversationEntry["decision"], string> = {
  auto_reply: "Answered automatically",
  draft: "Draft prepared for staff",
  escalate: "Handed to a person",
};

// Plain text (HubSpot renders the note body as HTML, so it is escaped).
export function noteBody(e: CrmConversationEntry): string {
  const lines = [
    `Support conversation (${e.channel})`,
    `Outcome: ${DECISION_TEXT[e.decision]}${e.reason ? `: ${e.reason}` : ""}`,
    ...(e.intent ? [`Topic: ${e.intent}`] : []),
    ...(e.summary ? [`Summary: ${e.summary}`] : []),
    ...(e.slackLink ? [`Slack: ${e.slackLink}`] : []),
    ...(e.transcript ? ["", "Transcript:", e.transcript] : []),
  ];
  return lines.map((l) => l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")).join("<br>");
}
