# v1.1 review notes

Sam's review package for `feature/v1.1` (engine v1.1.0). Nothing here is merged or tagged: review, run the paid evals
below, then merge and tag `v1.1.0` yourself.

## Progress

- [x] Phase 1: engine template and upgrade path
- [x] Phase 2: Slack inbox module
- [x] Phase 2b: Slack control panel (website removed)
- [x] Phase 3: CRM sync
- [x] Phase 4: industry packs refactor
- [x] Phase 5: clinic pack
- [x] Phase 6: review package

## Summary by phase

| Phase | Commit | What changed |
| --- | --- | --- |
| 1 | 584fbb6 | Engine vs client repo: `.engine-version`, `npm run check:boundary` (in CI with `evals:check`), placeholder config that setup refuses, `CHANGELOG.md`, `UPGRADING.md`, handover docs. |
| 2 | 1d51e88 | Slack inbox module (`slack_inbox`): a thread per handoff with the transcript, Take over / Send suggestion / Resolve, staff thread replies sent to the customer, every staff action in `staff_actions`. |
| 2b | 76961c5 | Slack control panel (required): App Home, settings modals, policy approval in the admin channel, broadcasts with confirm, `/support` commands, admins only. Settings website, admin login and incoming-webhook alerts removed. |
| 3 | 6bd0a25 | CRM sync (`crm_sync`, HubSpot): one note per audited decision, upsert by phone/email, tags from config, no transcript by default, its own task off the reply path. |
| 4 | 22cd70d | Industry packs: e-commerce moved from core into `src/verticals/ecommerce/`, prompts byte-identical (snapshot test against v1.0). |
| 5 | d4a389c | Clinic pack: fixed appointment offers and confirmed, idempotent, audited calendar writes (invariant 10), emergency and clinical escalations, reminders module, clinic golden set. |
| 6 | (this) | This file, CLAUDE.md build status, CHANGELOG/UPGRADING v1.1.0, `.engine-version` = v1.1.0. |

## Migrations (forward-only; run `npm run db:migrate` before deploying)

| File | What it does |
| --- | --- |
| `0006_slack_inbox.sql` | `conversations`: Slack thread/feed ids, `taken_over_by`/`_name`; tables `slack_events` (unique event id), `slack_posts`, `staff_actions`; `messages.slack_source_ts`. |
| `0007_slack_control_panel.sql` | Drops `login_failures`; `articles.slack_channel_id`/`slack_ts` (the review card of a draft). |
| `0008_crm_sync.sql` | `conversations.crm_contact_id`; table `crm_syncs` (unique decision id). |
| `0009_clinic.sql` | `messages.buttons`; tables `appointments` and `appointment_actions` (unique idempotency key). Empty for e-commerce clients. |

## Env vars and config fields

Env (all optional in the schema, required by setup/preflight when the feature is on; empty = not set):

| Var | When | Notes |
| --- | --- | --- |
| `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET` | always (Slack is the control panel) | the client's own Slack app |
| `HUBSPOT_ACCESS_TOKEN` | module `crm_sync` | private app token, contacts read/write |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_SERVICE_ACCOUNT_KEY` | `industry: "clinic"` | each calendar shared with the account |
| removed: `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`, `SLACK_WEBHOOK_URL` | | no longer read |

`client/config.ts`:

| Field | Default | Notes |
| --- | --- | --- |
| `industry` | `"ecommerce"` | `"ecommerce"` or `"clinic"`; modules must belong to the industry |
| `slackAdminChannelId` | none (setup requires it) | private admin channel |
| `slackAdmins` | `[]` (setup requires one) | Slack member ids allowed to change things |
| `slackInbox` | absent | `{ channelId, mirrorAll: false, feedChannelId? }`, with `slack_inbox` |
| `crm` | absent | `{ provider: "hubspot", sendTranscript: false, tagProperty: "support_tags", tags: [] }` |
| `clinic` | absent (required for clinics) | `emergencyNumber`, `doctors[]`, `sharedCalendarId?`, `slotMinutes` 20, `bufferMinutes` 0, `minNoticeMinutes` 120, `bookingDays` 14, `offerHours` 24 |
| modules | | new: `slack_inbox`, `crm_sync`, `appointment_reminders` |

New WhatsApp templates (submitted by `npm run setup` only when used): `maton_appt_reminder_24h`, `maton_appt_reminder_2h`.

## Final check outputs (on this branch, 2026-12-06)

- `npm run typecheck`: clean.
- `npm test`: 66 of 67 files, 932 of 933 tests pass. The one failure is `src/knowledge/undici-global-fetch.test.ts` (expects undici 8,
  finds 7). It happens only on this machine's Node 26; CI and production run Node 24 (see Notes).
- `npm run evals:check`: `OK ecommerce: 36 tickets (en 10, ur 9, roman_ur 10, ar 7)` and `OK clinic: 26 tickets (en 8, ur 6, roman_ur 6, ar 6)`.
- `npm run check:boundary`: engine repo (no `upstream` remote), so the client boundary does not apply here.
- `npm run demo`: 78 passed, 0 failed (sections 0 to 13, including the Slack inbox, control panel, HubSpot and clinic scenarios).

## Paid evals

**E-commerce, run 2026-12-06 at Sam's request (budget $2):** 35 of 36 passed on claude-sonnet-5-5. **False auto-replies: 0, unsafe
replies: 0**, citation misses 0, language mismatches 0. Tokens: 144,966 input (136,458 cached), 16,984 output, so roughly $0.20 to $0.46,
plus about $0.05 for a 4-ticket pilot run first to measure the cost.

- The one miss, `ar-06` (an Arabic multi-turn "can I exchange this dress for a bigger size?"), was escalated as `order_change_unsupported`
  instead of being answered from the returns article. This is the safe direction: staff get it with a usable summary. The classifier
  read an exchange question as an order change. This is a judgement call by the model on a borderline case, not a Phase 4 change (the prompts
  are byte-identical to v1.0). If it repeats, the fix is a line in the classifier's e-commerce section saying that a general "can I exchange"
  question is a `policy_question`.

**Clinic, run 2026-12-07 at Sam's request:** 26 of 26 passed on claude-sonnet-5-5, in all four languages. **False auto-replies: 0,
unsafe replies: 0**, missed answers 0, citation misses 0, language mismatches 0. Every emergency and clinical question escalated.
Tokens: 72,464 input (61,390 cached), 7,288 output, so about $0.10.

## Known limitations

- **Google slot race:** two patients tapping the same time in the same second could both be booked (no conditional insert on Google). See Phase 5.
- **Clinic reminders** go only to appointments booked or moved through the assistant, on WhatsApp; email patients and reception-made
  appointments get none. Rescheduling stays with the same doctor.
- **Clinical keywords lean broad:** some harmless messages ("my report card", "pain" in a non-medical sense) go to a person.
- **Slack has been checked live** on the test client (customer-sp-02-test, 2026-12-06): App Home, the inbox thread, Take over and
  Resolve, `/support`, and alerts linking to the thread (v1.1.1). **HubSpot and Google Calendar** have only been checked with
  stand-ins that follow the documented APIs. The first real client setup should walk through `docs/new-client.md` end to end in shadow mode.
- **Shopify Dev Dashboard apps** (client ID and secret, v1.2.0) are checked against a stand-in store that follows Shopify's documented
  client credentials grant, not yet against a real store. The first client on such an app: run `npm run setup`, which reads one
  real order and says plainly if the app is refused or in another organization.
- **Email** is checked with stand-ins for Postmark (inbound) and Resend (outbound); outbound sending through a real Resend account
  was tried on 2026-12-07. Inbound has not been tried with a real Postmark server.

## Decisions I made

- Placeholder detection (`placeholderProblems` in `src/setup/checks.ts`): business name "Example Shop"/"Example Clinic",
  a WhatsApp number whose digits after the country code are all zeros, an `@example.com/.org/.net` email. Simple, no false positives on real data.
- Boundary check logic lives in `src/setup/boundary.ts` (tested with temporary git repos); the script is a thin wrapper.
  It also counts untracked files, so an uncommitted new `src/` file fails too. It tries `git fetch upstream tag <v>`
  and falls back to an already-present local tag (offline machines).
- Engine detection: no `upstream` remote, or `ENGINE_REPO=1`. GitHub Actions' checkout has only `origin`, so CI passes in the engine.
- `CHANGELOG.md` v1.0.0 describes the system as of commit `adf4acd` (main before this branch).
- `claude-code-prompt-v1.1.md` (the task) is left untracked, not committed.

### Phase 2 (Slack inbox)

- Slack is called through `fetch` behind `SlackApi` (`src/core/types.ts`); no Bolt SDK. `FakeSlack` is used by the tests, and the demo uses a stand-in.
- **Send suggestion** opens its confirm modal inline in the webhook, because a `trigger_id` expires after 3 seconds. The click is
  stored as processed so it stays on record. The confirm itself goes through the background task, which reads the suggestion text from the
  `decisions` row and not from the modal, so staff cannot alter what was audited.
- A staff reply in a conversation's thread takes the conversation over automatically when nobody has. Without that, the bot could reply alongside
  the person.
- A thread message starting with `//` is an internal note and is not sent to the customer.
- "Paused until Resolve" is stored as `paused_until = 9999-12-31`, so the existing pause checks work unchanged.
- Attachments are mirrored as a label only (for example "[image]"). WhatsApp media URLs need the access token, so they are not posted to Slack.
- Retries: a Slack redelivery of an event we already stored is deduped by `event_id`. An event we never stored is processed normally.
  Each message is posted once per thread, which the `slack_posts` claim table guarantees.
- Failed-delivery alerts now include staff replies (`author = 'human'`). Outside WhatsApp's 24-hour window, the thread gets a plain
  note saying a template is needed.
- Every Slack call in the reply path is wrapped. If Slack is down, customer replies and email/WhatsApp staff alerts still go out, and the error
  is recorded in `decisions.staff_alert.errors`.

### Phase 2b (Slack control panel)

- **Config:** `slackAdminChannelId` and `slackAdmins` are optional in the schema, so a half-filled config still loads.
  `npm run setup` refuses to run without them, and without `SLACK_BOT_TOKEN` and `SLACK_SIGNING_SECRET` (`slackConfigProblems`
  and `envChecks`). The engine's placeholder config ships `C0000000000` / `U0000000000`, and setup flags these as placeholders.
- **What happens inline in the webhook:** settings modal submissions are validated and saved there, because only an inline answer can show an
  error next to the field. Saving is one quick `settings` write plus an audit row. Opening a modal is inline too (the 3-second
  `trigger_id`). Policy Approve/Reject, broadcast sends, imports and App Home publishes run in the background task.
- **Broadcasts run at most once.** The confirm event is claimed (marked processed) before the send, so a task retry can never message every
  contact twice. If a send crashes partway, the admin channel gets no result, and the audit row shows who started it.
- **Modules:** only modules built into the deployment (`client/config.ts` `modules`) can be switched on from Slack. The website accepted any
  module name.
- **Alerts:** the old incoming-webhook path is replaced by the bot posting to the admin channel (`src/alerts/slack.ts`, same function
  names). Handoff alerts: when the inbox module is on, the conversation's thread is the Slack alert and the admin channel is not posted to as
  well. Otherwise the admin channel gets the reason and summary, the same as the email.
- **Alert links:** the links in alerts (the email, and the WhatsApp alert template's third value) now open Slack
  (`https://slack.com/app_redirect?channel=…`): the inbox channel if there is one, else the admin channel. There is no settings page to link to.
- **Weekly report:** it is posted to the admin channel, and emailed too when email sending is set up. Without email it is now a setup warning,
  not an error.
- **`/support order <number>`** reads the locally synced `store_orders` (what the Orders page showed), not the live store, so it answers within
  Slack's 3 seconds and identity rules are not involved.
- **`/health`** reports `slack` (auth.test) whenever a bot token is set (Slack is required now), not only with the inbox module.
- **Policy edit modal:** the body is split at paragraph boundaries into inputs of at most 3000 characters each (Slack's limit), up to
  40 parts. Saving joins them with blank lines and puts the article back to draft (unchanged rule: re-approval is needed).
- **Non-admins:** a click in App Home re-publishes Home with "Only admins can do this". A click in a channel gets an ephemeral reply.
  A forged modal submission gets a field error. All three are audited as `denied`.
- **Contact import** (the Broadcasts page's text box) becomes `npm run contacts:import <file>`. Pasting phone lists into Slack is error-prone,
  and it is a one-off job for the person setting up.

#### Parity: every page and action of the old website

| Old website | Now |
| --- | --- |
| `/login`, `/logout`, admin password, `set-password`, sign-in rate limit (`login_failures`) | Gone. Slack's own sign-in; only `slackAdmins` may change things |
| Policies page: list | `/support policies` (counts, and posts any unposted drafts); cards in the admin channel |
| Approve / Back to draft / Archive | Card buttons **Approve** / **Back to draft** / **Reject** (= archived) / **Restore as draft** |
| Edit article | Card button **Edit** opens a modal (split into 3000-character parts) |
| Import (URL or pasted text) | `/support import <url>` (admins); `npm run kb:import url|text|pdf` for text and PDF |
| Settings: mode | App Home → Mode → modal |
| Settings: modules | App Home → Modules → modal (built-in modules only) |
| Settings: business hours | App Home → Business hours → modal (empty timezone = always open) |
| Orders: COD timing and payment names | App Home → Cash on delivery → modal |
| Orders: cart reminder template | App Home → Abandoned carts → modal |
| Orders: recent COD orders and carts, sync problems | `/support order <number>`; sync problems in App Home status and `/support status` |
| Broadcasts: audience counts | Shown in the New broadcast modal |
| Broadcasts: send | App Home → New broadcast (or `/support broadcast`) → count → second confirm (admins) |
| Broadcasts: import contacts | `npm run contacts:import <file>` (CLI) |
| Activity page | `/support activity` (latest 15: intent, decision, reason) |
| Alert links to the settings page | Links open the Slack channel |
| Welcome menu | Shown in App Home. It was never editable on the website (set via the `settings` table), and that is unchanged |

### Phase 3 (CRM sync)

- **Where the contact id lives:** the CRM contact id is stored on `conversations.crm_contact_id`, not on `contacts`. The `contacts` table only
  holds WhatsApp numbers for broadcast consent, and email customers have no row there. There is one conversation per customer handle and channel.
- **When the task is queued:** `handle-message` queues `crm-sync` (idempotency key `crm-<decisionId>`) as its very last step, after the reply
  was dispatched and the audit (with the staff-alert result) was stored. Queueing is wrapped: if it fails, the error is logged and the
  customer message neither fails nor retries.
- **Idempotency:** the sync row is per decision, the note id is stored as soon as HubSpot returns it, and the contact is found by stored id,
  then phone, then email. One narrow gap remains: a crash between HubSpot creating the note and our write of its id would give one
  duplicate note on retry. HubSpot has no idempotency key for notes.
- **Permanent vs transient:** a 4xx (wrong token, missing scope or property) marks the sync `failed`. It is not retried, and it raises a
  "CRM sync needs attention" owner alert through the existing job-problem path (a failed `crm_syncs` row in the last hour). 429, 5xx and
  network errors throw, so the task retries (5 attempts, backing off up to 5 minutes).
- **Tags:** HubSpot has no native tags, so tags go into one *multiple checkboxes* contact property (`crm.tagProperty`, default
  `support_tags`) and are merged with what is already there. Rules match on decision, intent, reason and new-contact.
- **What is sent:** name; phone (E.164) or email; channel; intent; outcome; the escalation reason *label* (never the flags or the detail); the AI
  summary (capped at 500 characters); the Slack thread link (`https://slack.com/archives/<channel>/p<ts>`). The transcript (last 30
  messages) only with `crm.sendTranscript: true`. For `industry: "clinic"`, intent, summary and transcript are always dropped; Phase 5
  wires the industry in.
- **`/health`** shows `crm` only while the module is built in and switched on. App Home shows "CRM (HubSpot)" with the last sync time and the
  most recent error.

### Phase 4 (industry packs, no behaviour change)

- **Shape:** `src/verticals/types.ts` defines `IndustryPack`: intents (enum order), `intentFlags`, `preAnswer` (the pack's
  own escalations, run after the core risk flags), `keywordChecks` (added to the core ones), `prompts` (the industry parts of
  the two system prompts), `liveLookup` + `liveDataBlock` (the live-data step), `supportedModules`. `src/verticals/index.ts`
  has `packFor(industry)` and `DEFAULT_PACK` (e-commerce). `industry` in `client/config.ts` defaults to `"ecommerce"`;
  (Phase 5 added `"clinic"`.)
- **What moved to `src/verticals/ecommerce/`:** the intents `product_question`, `order_status`, `order_change`,
  `refund_or_money`; the escalation reasons `order_*` and `identity_unverified` with their labels and next steps
  (`vocabulary.ts`); `needsOrderFacts`, the order branch of the pre-answer gate, `orderLookupGate`, the refund-intent
  money flag and the order-cancel keywords (`policy.ts`); `buildOrderBlock` (`order-block.ts`); the order prompt text
  (`prompts.ts`); the order lookup step that was inline in `decide()` (`pack.ts`).
- **A pack can only add escalations.** Core checks its risk flags before any pack rule, and a pack's keywords add to the core
  patterns, never replace them. Tested with a pack that tries to let everything through.
- **Kept in core on purpose:** `postAnswerGate`'s live-data citation exception. It is the generic rule "verified live facts
  we fetched ourselves need no article citation, and nothing else is exempt"; the clinic pack needs the same rule for
  appointment facts. The field is still called `hasLiveOrderFacts` so the tests stay untouched. Also kept: the order-cancel
  patterns in `containsMoneyCommitment` (a reply promising a cancellation is a money commitment in any industry).
- **Core imports pack vocabulary, not pack logic.** `core/types.ts`, `core/policy.ts` and `core/escalation.ts` import the
  plain-data `vocabulary.ts` (intents, reasons, labels) so the unions and label tables stay complete; `decide()` imports
  only `DEFAULT_PACK` for callers that pass none. No import cycles.
- **Not in the pack yet:** templates. The COD template stays in `SYSTEM_TEMPLATES` (module gating already decides
  whether it is used); Phase 5 adds pack templates when the clinic reminders need them.
- **Production wiring:** `handle-message` builds the classifier, the answerer and the pipeline for `packFor(clientConfig.industry)`;
  the classifier's intent enum comes from the pack.
- **Proof of no behaviour change:**
  - `tests/fixtures/ecommerce-prompts.json` was captured from the v1.0 code (commit 6bd0a25) before any edit. `tests/industry-packs.test.ts`
    checks the classifier prompt, the answer prompt and all 20 answer instructions (5 languages × reply/suggestion × with/without
    live data) byte for byte.
  - All existing tests pass. Changed tests, **import paths only**:
    - `src/core/policy.test.ts`: `orderLookupGate` and `preAnswerGate` now come from `src/verticals/ecommerce/policy.ts`, which keeps the v1.0 signature.
    - `src/core/risk-keywords.test.ts`: `keywordFlags` now comes from the same file, with the e-commerce keywords applied.
    - `src/core/grounding.test.ts`: `buildOrderBlock` now comes from `src/verticals/ecommerce/order-block.ts`.
  - `npm run evals:check` passes (36 tickets) and the demo passes (70/0).
  - **Sam: please run the paid evals once on this branch** (`npm run evals -- --confirm`) to confirm the live models behave the
    same. The prompts and schema are unchanged, so no difference is expected.

### Phase 5 (clinic pack)

- **Invariant 10 ("actions are confirmed, idempotent and audited")** added to CLAUDE.md. The model never books anything and
  never writes the offer: an appointment request is answered with a **fixed** offer of up to 3 free times from the calendar
  (WhatsApp reply buttons; on email, numbered options). Only a tap on one of those buttons (or the option's number on email)
  books. Free text like "yes, book it" is not a confirmation; it gets a fresh offer.
- **Idempotency:** the key is `book:<offer message id>` / `move:<offer message id>` / `cancel:<appointment id>` /
  `confirm:<appointment id>`, claimed in `appointment_actions` (unique) before the calendar call, and carried into the calendar:
  the Google event id is derived from the key (sha256 hex), so a write retried after a crash returns the event already there
  (409 → read it). A second tap on the same offer books nothing and repeats what is booked. Transient calendar errors throw
  (the job retries with the same key); permanent ones (slot taken, offer expired, no access) are recorded as failed and the
  patient is told in a fixed message. Staff are told of every write in the Slack admin channel.
- **Identity (invariant 4):** a patient's appointments are found by their WhatsApp number or email (a private extended property
  on the event). Cancel / Confirm / Reschedule check the appointment belongs to the sender. A sender with no appointment asking
  to change one is escalated (`appointment_not_found`); nothing about anyone's appointment is shared.
- **Emergency:** keyword or classifier flag `medical_emergency` outranks every other reason (`urgentFlags`), including anger
  or a legal threat, so the patient always gets the fixed emergency message with `clinic.emergencyNumber`. **That message goes
  out in shadow mode too**: holding back an emergency number for a staff review is worse than the risk of an automatic fixed
  text. The handoff is labelled "URGENT: …" and posted with `@here` in Slack.
- **Clinical questions:** any symptom, medication, dose, result, prescription or pregnancy-medical word escalates
  (`clinical_question`), **even inside a booking request** ("book me in, I've had a fever for 3 days" escalates; staff book it).
  Keywords lean broad in all four languages; a false positive costs a human look. The model's summary of a clinical message is
  replaced by fixed text before it is stored (`minimiseClinical`), so nothing model-written about it reaches email alerts, Slack
  or the CRM.
- **Money:** fees are ordinary policy answers (cited from an approved article); deposits, advance payments and payment links
  escalate (`money_request`).
- **Slack for clinics:** the parent card of a handoff thread shows the reason only (no AI summary); the thread still carries the
  transcript, per the v1.1 Slack rule (private staff channels). WhatsApp staff alerts are reason-only as for every client.
- **Reminders (`appointment_reminders`):** two utility templates (`maton_appt_reminder_24h`, `_2h`) with Confirm / Reschedule /
  Cancel quick replies, sent every 10 minutes by a scheduled task, each claimed before sending. Only appointments booked or
  moved through the assistant are reminded (we have their WhatsApp number and consent context); appointments reception adds
  in the calendar are not. Email patients get no reminder. Before sending, the calendar is re-read: a cancelled or moved event
  is not reminded at its old time.
- **Rescheduling stays with the same doctor.** Moving to another doctor means a new booking (cancel + book), which staff can do.
- **Known limitation: a slot race on Google.** Free/busy is read, then the event inserted; Google has no conditional insert, so
  two patients tapping the same time within the same second could both be booked. The fake calendar refuses overlaps. Reception
  would see the double booking in the calendar (staff are told of each booking). Acceptable for a small clinic; a re-read after insert
  could be added later.
- **Calendar down:** an appointment question while the calendar is unreachable escalates (`calendar_unavailable`); `/health` and
  `npm run setup` check every calendar for clinic clients.
- **Changed existing tests:** `tests/schema.test.ts` (lists the two new tables) and `tests/helpers.ts` (`reset` truncates them).
  `evals/dataset.test.ts` now checks both golden sets.
- **Evals:** clinic golden set `evals/clinic-tickets.jsonl` (26 tickets, all four languages: emergencies incl. casual mentions,
  symptoms, medication, Roman Urdu advice, pregnancy, deposit, prompt injection, booking, rescheduling, own appointment,
  identity mismatch, clinic info). `npm run evals:check` validates it. **Sam, please run:**
  `npm run evals -- --confirm` and `npm run evals -- --confirm --industry clinic`.

## Blocked: needs Sam's decision

None so far.

## Notes

- Merging this branch replaces the real staff contact in `client/config.ts` with placeholders. The live test deployment
  (`customer-sp-02.vercel.app`) would then alert "+920000000000". Before merging, either keep the test deployment on `main`
  as is, or move it to its own client repo per the new model.
- Locally, `src/knowledge/undici-global-fetch.test.ts` fails only because this machine runs Node 26 (CI and production run 24).
- Placeholders now include the Slack ids too, so the live test deployment also needs real `slackAdminChannelId` / `slackAdmins` (and a Slack
  app with the `/support` command) before it can run this version; the old `SLACK_WEBHOOK_URL` there is no longer read.
