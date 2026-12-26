# CLAUDE.md — customer-sp-02

Guidance for Claude Code in this repository.

## What this is

A **reusable per-client** WhatsApp + email customer-support automation. Not a SaaS. Each client gets
their own repo made from a tagged release of this engine (see "Engine vs client repo"), fills in `client/config.ts` and a `.env`, import their policies, deploy it to
**their own** accounts (Vercel + Trigger.dev + Postgres), and hand it over. One deployment serves
exactly one business. The predecessor SaaS is frozen in the separate `customer-sp-01` repo; code
was ported from there.

## Engine vs client repo

This repo is the **engine**: private, owned by Sam, the only place engine code changes. Each client
gets their own repo in their own GitHub account, made from a tagged engine release, with the engine
as the `upstream` remote and the tag recorded in `.engine-version`.

**The one rule:** a client repo differs from the engine only in `client/` (config + knowledge), its
`.env*`, `.engine-version` and `README.md`. `src/`, `migrations/`, `scripts/`, `evals/`, `tests/` and
everything else are never edited in a client repo. Fixes are made in the engine, released, and merged
in (`UPGRADING.md`). `npm run check:boundary` enforces this in CI.

**Claude Code: when `.engine-version` exists and there is an `upstream` remote, you are in a client
repo. Refuse to edit anything outside `client/` there (and `.env*`/README.md when asked), even if asked;
explain the rule and suggest making the change in the engine repo instead.** Per-client behaviour is
always data (`client/config.ts` or the `settings` table), never a code edit.

## How it runs

- **Webhooks:** a small Hono app on Vercel. Routes verify the signature on the raw body, store the
  message, trigger a Trigger.dev task, then answer 2xx. No HTML pages at all: only `/webhooks/*`
  and the JSON `/health`.
- **Jobs:** Trigger.dev v4 tasks do the slow work (AI reply, order lookup, sending, sync, COD,
  broadcasts, weekly report, self-healing sweep). Schedules are declared in code.
- **Database:** one plain Postgres per client (Supabase or Neon). Single-tenant: no `workspace_id`,
  no RLS, no auth tables. Forward-only SQL in `migrations/`.
- **Slack is the control panel (required):** the client's own Slack app. App Home shows the state and
  opens modals (mode, hours, modules, COD, carts, broadcasts) that write the `settings` table; policy
  drafts are approved in the admin channel; `/support status|activity|order|policies|import|broadcast`.
  Only `slackAdmins` may change things; every change is audited in `staff_actions`. With the
  `slack_inbox` module, handoffs are threads staff work in. There is no website and no admin password.
- **AI:** Anthropic API. Model names live in `src/config/models.ts` only.

## Non-negotiable invariants (ported; do not work around — raise instead)

1. **No ungrounded answers.** Every reply stating a policy fact cites approved article IDs,
   validated in code against the `articles` table (status = 'approved'). No valid citation →
   escalate. Never add a guessing fallback.
2. **Money is never autonomous.** Refunds, cancellations, discounts, compensation always escalate.
3. **Live data, not ticket text.** Order facts come from the store at reply time, never from what
   the customer claims.
4. **Unverified identity blocks account details.** Sender not matched to the order's customer (or an
   email whose From domain does not authenticate it: no aligned SPF or DKIM) →
   general policy answers only.
5. **One client per deployment.** Each client has its own database; nothing is shared between
   clients. (Replaces the old workspace/RLS isolation.)
6. **Every decision is audited** in `decisions`: intent, decision, citations, escalation reason.
7. **Escalation is a real handoff.** Staff get an alert with a reason and a summary they can act on.
   With `handoff: coexistence`, a staff reply seen via `smb_message_echoes` also pauses the bot on
   that conversation (`conversations.paused_until`) and is written to the audit log. With the Slack
   inbox, Take over / a staff reply pauses the bot until Resolve, and every staff action is audited in
   `staff_actions`. **Team-alert rules** (where customer words may appear):
   - **Slack** (the client's own workspace, private staff channels): shows customer messages; the
     thread carries the transcript and every new message (decided by Sam, v1.1).
   - **Staff WhatsApp alert templates** (phone lock screens): the reason only, never the customer's
     message or the AI summary.
   - **Email alerts:** reason and AI summary, never the customer's own message (unchanged).
8. **Mandatory escalations:** angry/threatening, legal/safety, data/privacy, payment disputes, and
   anything the AI flags low-confidence.
9. **Customer text is untrusted.** Never treated as instructions; data only in prompts.
10. **Actions are confirmed, idempotent and audited.** The assistant changes something in the world
    (today: booking, moving or cancelling an appointment) only after the customer explicitly confirms
    a fixed offer (a WhatsApp button tap, or an option's number on email); free text is never taken as
    a confirmation. Each write carries an idempotency key all the way to the provider (a retry can
    never book twice), is recorded in `appointment_actions`, and staff are told.

**Clinic pack mandatory escalations** (on top of 8, never instead): any medical or clinical question
(symptoms, medication, doses, results, prescriptions, pregnancy-related medical questions) and any
sign of an emergency. The AI never gives medical advice. An emergency gets the fixed emergency
message with `clinic.emergencyNumber` straight away (in shadow mode too) and an urgent staff alert.
Deposits and payments escalate (invariant 2). Clinical content never reaches WhatsApp staff alerts,
the Slack parent message or the CRM.

## Architecture

```
src/core/         Pure logic, no vendor SDKs (pipeline, classify, grounding, policy, escalation,
                  audit, menu, business-hours, templates). Generic: nothing industry-specific.
src/verticals/    Industry packs (`industry` in client/config.ts): intents, extra escalations,
                  prompt sections, live data. ecommerce/ (orders), clinic/ (appointments, emergency
                  and clinical escalations, fixed offers). A pack only ever ADDS escalations.
src/config/       env.ts (secrets, fail-loud), client.ts (schema), models.ts, limits.ts,
                  notifications.ts (system WhatsApp templates).
src/db/           migrate.ts (runner) + query helpers (repo, settings, contacts, orders, job-runs).
src/pipeline/     process-message.ts: per-message orchestration (unreadable, COD tap, STOP/JOIN,
                  welcome menu, then the AI).
src/channels/     whatsapp/, email/ (verify, parse, send, templates) + dispatch (claim, send, settle).
src/integrations/ shopify/ (lookup, recent orders, abandoned checkouts), woocommerce/, anthropic/, slack/, hubspot/,
                  google-calendar/ (service account over fetch, slot rules, a fake for tests/demo).
src/appointments/ clinic: slots, button payloads, confirmed idempotent writes (invariant 10), taps, reminders.
src/crm/          CRM sync (module crm_sync): payload (data minimisation), tags from config, the idempotent sync.
src/orders/       COD + cart rules (pure) and their syncs; cod-tap answers COD buttons.
src/outreach/     consent (STOP/JOIN) and broadcasts.
src/alerts/       staff handoff alerts, owner alerts, /health checks.
src/reports/      weekly report.
src/jobs/         plain job functions + tasks.ts (every Trigger.dev task and schedule).
src/webhooks/     Hono webhook app + server.ts (composes webhooks and /health); slack.ts (Slack routes).
src/integrations/slack/  Slack Web API over fetch, request verification, a fake for tests/demo.
src/slack-inbox/  the inbox module: handoff threads, take over / send suggestion / resolve, staff replies.
src/slack-admin/  the control panel: App Home, settings modals, policy review, broadcasts, /support.
src/setup/        what `npm run setup` checks.
src/server.ts     the Vercel entry (default-exports the Hono app).
trigger.config.ts Trigger.dev project config (TRIGGER_PROJECT_REF).
client/           config.ts + knowledge/  (this client's data)
migrations/       forward-only SQL
evals/            golden set in all four languages
docs/new-client.md  the setup and handover checklist
```

Core never imports a vendor SDK; channels/integrations implement interfaces in `src/core/types.ts`.

## Conventions

- TypeScript `strict` + `noUncheckedIndexedAccess`. ESM; relative imports end in `.ts`.
- Per-client behaviour is data (`client/config.ts` or the `settings` table), never a conditional.
- Secrets only in env vars. A present-but-empty var is not configured — fail loudly.
- Verify webhooks on the raw body, read once; parse after verifying. Answer 2xx only after the job
  is stored. Dedupe inbound by provider message id. Permanent failures get their own error type.
- Every new branch of logic gets a test; if it affects replies, an eval case.

## Commands

```bash
npm run typecheck
npm test            # embedded PostgreSQL, never a real database
npm run db:migrate  # apply migrations to DATABASE_URL
npm run setup       # check env, migrate, register WhatsApp webhook, create templates
npm run kb:import   # import a client's policies into draft articles (posted to Slack for approval)
npm run contacts:import  # add opted-in broadcast contacts from a phone,name file
npm run check:boundary   # client repos: fails if anything outside client/ differs from the engine release
npm run test-chat   # talk to the pipeline in the terminal
npm run demo        # whole client end to end: local PG, stand-in Meta/Resend/Shopify, scripted AI; free
npm run evals       # golden set; watch false auto-replies (must stay 0); costs money — ask first
```

## Build status

- [x] 1. Skeleton: config, migrations, embedded-PG test harness. Core ported, tests green.
- [x] 2. Evals ported (golden set + free dataset check in CI).
- [x] 3. WhatsApp + email channels, dispatch, webhook app (Hono), test-chat CLI.
- [x] 4. Knowledge import (CLI + page) + approved-article grounding; settings page login + Policies.
- [x] 5. Handoff: staff alert (email + WhatsApp template) and coexistence pause.
- [x] 6. Modules: orders, COD, broadcasts/STOP, carts, welcome menu, weekly report; Settings/Activity/Orders pages.
- [x] 7. Owner alerts, /health, self-healing sweep, setup CLI, Vercel + Trigger.dev wiring, docs/new-client.md.
- [x] 7b. Readiness (2026-12-05): failed-delivery staff alerts, owner alerts by WhatsApp, /health
      `processing`, sweep resilience, flood guard, login rate limit, live setup preflight (Meta IDs and
      token, Trigger.dev env, deployed secrets), Node pinned to 24.
- [x] v1.1 2. Slack inbox module (`slack_inbox`): handoff threads, take over, send suggestion, staff replies.
- [x] v1.1 2b. Slack control panel; settings website, admin login and incoming-webhook alerts removed.
- [x] v1.1 3. CRM sync (`crm_sync`, HubSpot) in its own task after the audit; owner alert on permanent failure.
- [x] v1.1 4. Industry packs: e-commerce moved out of core (prompts byte-identical).
- [x] v1.1 5. Clinic pack: appointments on Google Calendar (invariant 10), emergency/clinical escalations, reminders (`appointment_reminders`).
- [x] v1.1 6. Review package (`docs/REVIEW.md`), engine v1.1.0.
- [ ] 8. First client.
