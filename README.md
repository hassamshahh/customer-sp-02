# customer-sp-02

A reusable WhatsApp + email customer-support automation you set up once per client and hand over.
**Not a SaaS** — one deployment serves one business, on the client's own accounts.

It answers customers from the business's approved policies and live store data, replies in the
customer's language (English, Urdu, Roman Urdu, Arabic), and hands anything sensitive or uncertain
to a person with a summary. Ported from the frozen `customer-sp-01` SaaS; its AI safety rules are
kept intact (see `CLAUDE.md`).

## Per-client setup (short version — full checklist in `docs/new-client.md`)

1. Copy this repo. Edit `client/config.ts` (business name, languages, staff, handoff, modules).
2. Create the client's accounts: Postgres (Supabase/Neon), Trigger.dev, Vercel, Anthropic; plus
   WhatsApp and/or email as needed. Put the secrets in `.env`.
3. `npm install && npm run db:migrate && npm run setup`.
4. `npm run kb:import <url|pdf|file>` to draft their policies; approve them on the settings page.
5. Deploy to Vercel + Trigger.dev, point the WhatsApp and email webhooks at it.
6. Run in **shadow mode** first (AI suggests, staff send); switch to autopilot once it looks right.

## Develop

```bash
npm run typecheck
npm test        # embedded PostgreSQL; never touches a real database
```

Node 24+. See `CLAUDE.md` for architecture, invariants and the build status.
