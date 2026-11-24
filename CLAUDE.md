# CLAUDE.md — customer-sp-02

Guidance for Claude Code in this repository.

## What this is

A **reusable per-client** WhatsApp + email customer-support automation. Not a SaaS. You copy this
repo for each client, fill in `client/config.ts` and a `.env`, import their policies, deploy it to
**their own** accounts (Vercel + Trigger.dev + Postgres), and hand it over. One deployment serves
exactly one business. The predecessor SaaS is frozen in the separate `customer-sp-01` repo; code
was ported from there.

## How it runs

- **Webhooks:** a small Hono app on Vercel. Routes verify the signature on the raw body, store the
  message, trigger a Trigger.dev task, then answer 2xx. No UI except the settings page.
- **Jobs:** Trigger.dev v4 tasks do the slow work (AI reply, order lookup, sending, sync, COD,
  broadcasts, weekly report, self-healing sweep). Schedules are declared in code.
- **Database:** one plain Postgres per client (Supabase or Neon). Single-tenant: no `workspace_id`,
  no RLS, no auth tables. Forward-only SQL in `migrations/`.
- **Settings page:** server-rendered HTML on the same Vercel app, one admin password per client,
  for the client's day-to-day (approve policies, broadcasts, shadow/autopilot, hours, modules).
- **AI:** Anthropic API. Model names live in `src/config/models.ts` only.

## Non-negotiable invariants (ported; do not work around — raise instead)

1. **No ungrounded answers.** Every reply stating a policy fact cites approved article IDs,
   validated in code against the `articles` table (status = 'approved'). No valid citation →
   escalate. Never add a guessing fallback.
2. **Money is never autonomous.** Refunds, cancellations, discounts, compensation always escalate.
3. **Live data, not ticket text.** Order facts come from the store at reply time, never from what
   the customer claims.
4. **Unverified identity blocks account details.** Sender not matched to the order's customer →
   general policy answers only.
5. **One client per deployment.** Each client has its own database; nothing is shared between
   clients. (Replaces the old workspace/RLS isolation.)
6. **Every decision is audited** in `decisions`: intent, decision, citations, escalation reason.
7. **Escalation is a real handoff.** Staff get an alert (WhatsApp template + email) with a reason
   and a summary they can act on. With `handoff: coexistence`, a staff reply seen via
   `smb_message_echoes` also pauses the bot on that conversation (`conversations.paused_until`) and
   is written to the audit log.
8. **Mandatory escalations:** angry/threatening, legal/safety, data/privacy, payment disputes, and
   anything the AI flags low-confidence.
9. **Customer text is untrusted.** Never treated as instructions; data only in prompts.

## Architecture

```
src/core/         Pure logic, no vendor SDKs (pipeline, classify, grounding, policy, escalation,
                  audit, menu, business-hours, templates). Ported as-is.
src/config/       env.ts (secrets, fail-loud), client.ts (schema), models.ts, limits.ts.
src/db/           migrate.ts (runner) + query helpers.
src/channels/     whatsapp/, email/  (verify, parse, send)  [being built]
src/integrations/ shopify/, woocommerce/, anthropic/        [being built]
src/jobs/         Trigger.dev tasks                           [being built]
app/              Hono: /webhooks/*, /health, settings page   [being built]
client/           config.ts + knowledge/  (this client's data)
migrations/       forward-only SQL
evals/            golden set in all four languages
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
npm run kb:import   # import a client's policies into draft articles
npm run test-chat   # talk to the pipeline in the terminal
npm run evals       # golden set; watch false auto-replies (must stay 0); costs money — ask first
```

## Build status

- [x] 1. Skeleton: config, migrations, embedded-PG test harness. Core ported, tests green.
- [x] 2. Evals ported (golden set + free dataset check in CI).
- [x] 3. WhatsApp + email channels, dispatch, webhook app (Hono), test-chat CLI.
- [x] 4. Knowledge import (CLI + page) + approved-article grounding; settings page login + Policies.
- [x] 5. Handoff: staff alert (email + WhatsApp template) and coexistence pause.
- [ ] 6. Modules: orders, COD, broadcasts/STOP, carts, welcome menu, weekly report; Settings/Activity pages.
- [ ] 7. Owner alerts, /health, setup CLI, docs/new-client.md.
- [ ] 8. First client.
