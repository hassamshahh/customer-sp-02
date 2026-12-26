# Changelog

Engine releases. Client repos record the release they run in `.engine-version` and upgrade by
merging the next tag (see `UPGRADING.md`).

## v1.2.1

- **Email senders are authenticated (invariant 4).** Anyone can write any From address, so an inbound
  email now counts as its sender only when the From domain vouches for it: an aligned SPF pass
  (Postmark's `Received-SPF`) or a DKIM signature by the From domain (`DKIM_VALID_AU` in
  `X-Spam-Tests`). Otherwise the sender is unverified (`messages.sender_unverified`, migration 0010):
  general answers only, no order facts, no appointment changes; those questions go to a person.
  Closes a forged-email path to cancelling a clinic patient's appointment by replying "3".
- **Tests never read the client's `client/config.ts`.** They run with a fixed fixture
  (`tests/fixtures/client-config.ts`), so a client repo with a real business name no longer fails
  `npm test` (and CI).
- **`check:boundary` works in client CI.** GitHub Actions has no `upstream` remote, so a client repo was
  taken for the engine and never checked. CI now recognises the engine by name (`ENGINE_REPOSITORY`),
  checks every other repo against the engine tag, and fails if the tag was never pushed to the client
  repo. Client repos must push their engine tag to `origin` (see `UPGRADING.md`).
- **Dependencies:** `npm audit` is clean (was 5 high): `hono`, `ws`, `css-what` patched; `domutils` 4.1.2
  forced under `linkedom`'s `htmlparser2` (policy import parses untrusted pages); Trigger.dev 4.9.10.

## v1.2.0

- **Shopify Dev Dashboard apps:** `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` as an alternative to
  `SHOPIFY_ACCESS_TOKEN`. The client credentials grant swaps them for a 24-hour token, renewed before
  it expires and replaced once if Shopify refuses it (401). Order lookup, COD sync, cart sync, setup and
  the Slack Home tab all use it. Read-only as before (`read_orders`).
- **Email with the Slack inbox:** a staff reply (or Send suggestion) to an email customer is emailed in
  the customer's email thread, and goes out as ordinary mail: only the assistant's replies carry
  `Auto-Submitted`. Tests and a demo step cover the whole path.
- **Dispatch:** a missing email setting now fails that one reply (so staff are told) instead of
  crashing the job and leaving the reply claimed until the sweep.
- Docs: `docs/new-client.md` has step-by-step Shopify (both app kinds) and email setup.

## v1.1.1

- Staff alerts (WhatsApp template and email) for a handoff now link straight to the conversation's
  thread in the Slack inbox, not just the inbox channel: the thread is opened first, then the alert
  is sent with its permalink (`chat.getPermalink`, no new scope). Failed-delivery alerts link to the
  conversation's thread too. If Slack cannot give a link, the alert still goes out with the channel link.

## v1.1.0

Tagged by Sam after review of `feature/v1.1` (the branch records `.engine-version` = v1.1.0).

Engine template and upgrade path, Slack inbox and control panel (the settings website is removed),
HubSpot CRM sync, and industry packs (e-commerce refactored out of core, plus a clinic pack with
appointments). See `UPGRADING.md` → "v1.1.0" for env vars, migrations, templates and settings.

- Engine vs client repo: `.engine-version`, `npm run check:boundary` (in CI), placeholders in
  `client/config.ts` that setup refuses to run with, `UPGRADING.md`, handover docs.
- Slack inbox module (`slack_inbox`): a thread per handed-off conversation with the transcript; Take
  over, Send suggestion (confirm modal), Resolve; staff replies in the thread go to the customer; every
  staff action audited (`staff_actions`). Migration 0006.
- Slack control panel (required): App Home, settings modals, policy review in the admin channel,
  broadcasts with a confirm step, `/support` commands; admins only (`slackAdmins`). Owner alerts,
  failed deliveries and the weekly report post to the admin channel. Removed: the settings website,
  admin login, `set-password`, `login_failures` (migration 0007), the incoming-webhook Slack alerts.
  Added `npm run contacts:import`.
- CRM sync module (`crm_sync`, HubSpot): one note per audited decision on the contact (upsert by
  phone/email, idempotent), tags from config, no transcript unless `crm.sendTranscript`; its own
  `crm-sync` task, so the CRM never delays a reply. Migration 0008, `HUBSPOT_ACCESS_TOKEN`.
- Industry packs (`src/verticals/`): e-commerce specifics (order intents, order gates, order prompt text, order-cancel
  keywords) moved out of core into the `ecommerce` pack with no behaviour change (prompts byte-identical). New config
  field `industry` (default `"ecommerce"`).
- Clinic pack (`industry: "clinic"`): appointment booking, rescheduling and cancelling on Google Calendar
  through fixed offers the patient confirms with a button (new invariant 10: confirmed, idempotent,
  audited in `appointment_actions`); mandatory escalation of any clinical question and of emergencies
  (fixed emergency message with the clinic's number); deposits escalate; no clinical content in alerts,
  the Slack parent card or the CRM. Module `appointment_reminders` (24h and 2h templates with
  Confirm/Reschedule/Cancel). Migration 0009, `GOOGLE_SERVICE_ACCOUNT_EMAIL`/`_KEY`, clinic golden set.

## v1.0.0

The first per-client release, ported from the frozen SaaS (`customer-sp-01`).

- WhatsApp (Meta Cloud API) and email (Postmark inbound, Resend/Postmark outbound) channels; Hono
  webhooks on Vercel verify signatures on the raw body, store, dedupe, and enqueue Trigger.dev jobs.
- AI replies grounded in approved policy articles only, with citations validated in code; shadow and
  autopilot modes; mandatory escalations (anger, legal/safety, privacy, payment disputes, money,
  low confidence, prompt injection); every decision audited.
- Live Shopify order lookup with identity matching; COD confirmation (Shopify/WooCommerce),
  abandoned-cart reminders, broadcasts with STOP/JOIN consent, welcome menu, weekly report.
- Staff handoff alerts by WhatsApp template, email and Slack incoming webhook; owner alerts;
  failed-delivery alerts; message-flood guard; `/health` with database, background and processing.
- Settings website (policies, settings, orders, broadcasts, activity) behind one admin password.
- `npm run setup` with live preflight (Meta IDs and token, Trigger.dev env, deployed secrets).
