import type pg from "pg";
import type { Queryable } from "./client.ts";

// Contacts and marketing consent. Only opted-in contacts ever receive a broadcast or cart
// reminder; a STOP always wins and an owner-attested import never overrides it.

export type Consent = "unknown" | "opted_in" | "opted_out";

export type Contact = { id: string; phone: string; name: string | null; consent: Consent; updated_at: Date };

// Digits only, international format (matches how WhatsApp gives numbers).
export function normalisePhone(raw: string): string {
  let d = raw.replace(/[^\d]/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  return d;
}

export async function setConsent(
  db: Queryable,
  input: { phone: string; consent: Consent; source: string; name?: string | null },
): Promise<void> {
  const phone = normalisePhone(input.phone);
  if (!phone) return;
  await db.query(
    "insert into contacts (phone, name, consent, consent_source) values ($1, $2, $3, $4)" +
      " on conflict (phone) do update set consent = excluded.consent, consent_source = excluded.consent_source," +
      " name = coalesce(contacts.name, excluded.name), updated_at = now()",
    [phone, input.name ?? null, input.consent, input.source],
  );
}

// Import, owner-attested. Sets consent to opted_in — but NEVER for a number that has opted out.
export async function importOptIn(db: pg.Pool, rows: { phone: string; name?: string | null }[]): Promise<{ added: number; skippedOptedOut: number }> {
  let added = 0;
  let skippedOptedOut = 0;
  for (const row of rows) {
    const phone = normalisePhone(row.phone);
    if (!phone) continue;
    const res = await db.query(
      "insert into contacts (phone, name, consent, consent_source) values ($1, $2, 'opted_in', 'import')" +
        " on conflict (phone) do update set name = coalesce(contacts.name, excluded.name)," +
        " consent = case when contacts.consent = 'opted_out' then 'opted_out' else 'opted_in' end," +
        " consent_source = case when contacts.consent = 'opted_out' then contacts.consent_source else 'import' end," +
        " updated_at = now() returning consent",
      [phone, row.name ?? null],
    );
    if ((res.rows[0] as { consent: Consent } | undefined)?.consent === "opted_out") skippedOptedOut += 1;
    else added += 1;
  }
  return { added, skippedOptedOut };
}

export async function optedInContacts(db: Queryable): Promise<Contact[]> {
  const { rows } = await db.query<Contact>(
    "select id, phone, name, consent, updated_at from contacts where consent = 'opted_in' order by updated_at desc",
  );
  return rows;
}

export async function consentCounts(db: Queryable): Promise<Record<Consent, number>> {
  const { rows } = await db.query<{ consent: Consent; n: string }>(
    "select consent, count(*)::text as n from contacts group by consent",
  );
  const counts: Record<Consent, number> = { unknown: 0, opted_in: 0, opted_out: 0 };
  for (const r of rows) counts[r.consent] = Number(r.n);
  return counts;
}
