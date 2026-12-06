# customer-sp-02

A reusable WhatsApp + email customer-support automation you set up once per client and hand over.
**Not a SaaS** — one deployment serves one business, on the client's own accounts.

It answers customers from the business's approved policies and live store data, replies in the
customer's language (English, Urdu, Roman Urdu, Arabic), and hands anything sensitive or uncertain
to a person with a summary. Ported from the frozen `customer-sp-01` SaaS; its AI safety rules are
kept intact (see `CLAUDE.md`).

## Per-client setup (short version — full checklist in `docs/new-client.md`)

1. Copy this repo. Edit `client/config.ts` (business name, languages, staff, handoff, modules, Slack channels and admins).
2. Create the client's accounts: Postgres (Supabase/Neon), Trigger.dev, Vercel, Anthropic, a Slack app (required: the control panel); plus
   WhatsApp and/or email as needed. Put the secrets in `.env`.
3. `npm install && npm run setup -- --check`, then `npm run setup` (migrates, creates the
   WhatsApp templates, prints the webhook addresses).
4. `npm run kb:import <url|pdf|file>` to draft their policies; approve them in the Slack admin channel.
5. Deploy: Vercel serves `src/server.ts`; `npx trigger.dev deploy` ships the jobs and schedules.
   Point the WhatsApp and email webhooks at it, and an uptime monitor at `/health`.
6. Run in **shadow mode** first (AI suggests, staff send); switch to autopilot once it looks right.

## Develop

```bash
npm run typecheck
npm test        # embedded PostgreSQL; never touches a real database
npm run demo    # this client end to end (email, WhatsApp, every module) with fake services; free
```

Node 24 (pinned: `engines` 24.x and `.nvmrc`; Vercel and Trigger.dev run 24). See `CLAUDE.md` for architecture, invariants and the build status.
