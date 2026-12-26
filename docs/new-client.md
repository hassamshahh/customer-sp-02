# Setting up a new client

One deployment serves one business, on that business's own accounts. Do these steps in order.
Allow about two hours, plus up to a day for Meta to review the WhatsApp templates.

## 1. Create the client's repo (in the client's own GitHub)

The engine (this repo) is private and owned by Sam. Each client gets their **own** repository, in
**their own** GitHub account or organisation, made from a tagged engine release. The client owns it,
and all of their accounts and data. Nothing is shared between clients.

1. The client creates a GitHub organisation (or uses theirs) and invites Sam as a member/collaborator.
2. Sam creates an empty **private** repo there, e.g. `theirshop-support`, and fills it from a release:

   ```bash
   git clone --branch v1.2.1 git@github.com:<engine-owner>/customer-sp-02.git theirshop-support
   cd theirshop-support
   git checkout -b main
   git remote rename origin upstream                      # the engine, for upgrades
   git remote add origin git@github.com:<client-org>/theirshop-support.git
   cat .engine-version                                     # must say the tag you cloned, e.g. v1.2.1
   git push -u origin main
   git push origin v1.2.1                                  # CI checks the boundary against this tag
   ```

3. From now on, only `client/`, `.env*`, `.engine-version` and `README.md` change in this repo.
   `npm run check:boundary` (also run in CI) fails if anything else differs from the engine release.
   Fixes go into the engine, get released, and are merged in (see `UPGRADING.md`).

## 2. Fill in `client/config.ts`

| Field | What to put |
| --- | --- |
| `businessName` | As customers know it. Used in staff alerts, the COD message, the weekly report. |
| `languages` | The languages customers write in (`en`, `ur`, `roman_ur`, `ar`). |
| `timezone` | IANA name, e.g. `Asia/Karachi`. The weekly report goes out Monday 09:00 here. |
| `phoneCountryCode` | Digits only, e.g. `92`. Turns local store numbers (`0300 …`) into WhatsApp numbers. |
| `staff` | Who else gets handoff alerts: a name, and a WhatsApp number and/or an email address. Slack always gets them, so this can be just names and emails. |
| `handoff` | `alert` (staff reply from anywhere) or `coexistence` (staff reply in the WhatsApp Business app, and their reply pauses the bot on that chat for 3 hours). |
| `modules` | The features this client has: `orders`, `email`, `cod`, `broadcasts`, `carts`, `welcome_menu`, `weekly_report`, `slack_inbox`. The client switches each one on or off in the Slack app's Home tab. |
| `slackAdminChannelId` | **Required.** The id (`C…`) of the private admin channel: policy drafts to approve, owner alerts, failed deliveries, the weekly report. |
| `slackAdmins` | **Required, at least one.** Slack member ids (`U…`, profile → ⋮ → Copy member ID) of who may change settings, approve policies and send broadcasts. Everyone in the channels can handle conversations. |
| `slackInbox` | With `slack_inbox`: `{ channelId: "C…", mirrorAll: false }` for the handoff threads (and `feedChannelId` with `mirrorAll: true`). |

### Clinics (`industry: "clinic"`)

| Field | What to put |
| --- | --- |
| `industry` | `"clinic"`. Modules allowed: `email`, `broadcasts`, `welcome_menu`, `weekly_report`, `slack_inbox`, `crm_sync`, `appointment_reminders` (no orders, COD or carts). |
| `clinic.emergencyNumber` | The number patients are told to call in an emergency (e.g. `1122`, or the clinic's emergency line). Sent in a fixed message, in shadow mode too. |
| `clinic.doctors` | Per doctor: an `id` (slug, e.g. `dr-sana`), the `name` patients see, the weekdays (`0` = Sunday) and `open`/`close` (HH:MM, local time), and the `calendarId` of their Google calendar. |
| `clinic.sharedCalendarId` | Instead of one calendar per doctor: one calendar for the clinic (events name the doctor). |
| `clinic.slotMinutes`, `bufferMinutes`, `minNoticeMinutes`, `bookingDays`, `offerHours` | Defaults 20, 0, 120, 14, 24: slot length, gap between slots, earliest bookable time, how far ahead, how long an offer of times stays valid. |

Calendar setup (in the clinic's own Google account):

1. Google Cloud console → a project → enable the **Google Calendar API**.
2. IAM → Service accounts → create one (no roles needed) → Keys → Add key → JSON. Put `client_email`
   in `GOOGLE_SERVICE_ACCOUNT_EMAIL` and `private_key` in `GOOGLE_SERVICE_ACCOUNT_KEY`.
3. In Google Calendar, share each doctor's calendar (or the shared one) with that email:
   **Make changes to events**. Copy each calendar's id (Settings → Integrate calendar).
4. `npm run setup` reads every calendar and fails on one it cannot reach.

Reception keeps using the calendar as before: anything they add there is busy for the assistant. Only
appointments the assistant booked or moved get reminders (with `appointment_reminders`, two WhatsApp
templates that setup submits). Medical questions and emergencies always go to staff; tell the clinic
someone must watch the Slack inbox during opening hours (emergency handoffs are posted with `@here`).

## 3. Create the client's accounts

Create each on the client's own account (or one you transfer to them at handover):

- **Postgres**: Supabase or Neon. Copy the pooled connection string, with `sslmode=require`.
- **Anthropic**: an API key. Set a monthly spend limit.
- **Trigger.dev**: a project. Copy the project ref (`proj_…`) and the production secret key (`tr_prod_…`).
- **Vercel**: a project for the web app. Import the new repository.
- **WhatsApp** (if any module or staff alert uses it): a Meta app with the WhatsApp product and the
  client's number on it. Meta shows three different long numbers; only one is the account ID:

  | Number | Where | Goes in |
  | --- | --- | --- |
  | App ID | developers.facebook.com → the app | nowhere |
  | Business portfolio ID | business.facebook.com → Business settings → Business info | nowhere |
  | WhatsApp Business Account ID | WhatsApp Manager → account settings, or the app's WhatsApp → API Setup | `WHATSAPP_WABA_ID` |
  | Phone number ID | the app's WhatsApp → API Setup, under the number | `WHATSAPP_PHONE_NUMBER_ID` |

  The sending number and the templates must be on the same WhatsApp Business Account.

  The access token must be **permanent**: Business settings → Users → System users → add an admin
  system user → **Assign assets**: the app, and the WhatsApp account with full control → then
  **Generate token** for that app, expiry **Never**, with `whatsapp_business_messaging` and
  `whatsapp_business_management`. Generate the token *after* assigning the account; a token made
  before keeps being refused ("This API is not supported for this WhatsApp Business Account"). The
  temporary token on the API Setup page expires within a day.

  Also copy the app secret (App settings → Basic) and choose a verify token (any random string).
- **Slack app (required).** There is no website: the client runs everything from Slack (settings,
  policies, broadcasts, alerts, and with `slack_inbox` the conversations themselves). In the client's
  Slack workspace:
  1. Create **private**, staff-only channels: `#support-admin` (admins: policy approvals, owner alerts,
     failed deliveries, the weekly report) and, with `slack_inbox`, `#support-inbox` (handoffs) and
     optionally `#support-feed` (every conversation). **Customer messages are shown in the inbox and
     feed channels**, so keep them private. A **clinic** must first confirm that patient messages in
     Slack are acceptable for them (their privacy obligations); if not, don't enable `slack_inbox`.
  2. api.slack.com/apps → **Create New App** → From scratch → the client's workspace.
  3. **OAuth & Permissions** → Bot Token Scopes: `chat:write`, `channels:history`, `groups:history`,
     `users:read`, `commands`. **Install to Workspace**, then copy the **Bot User OAuth Token**
     (`xoxb-…`) into `SLACK_BOT_TOKEN`.
  4. **Basic Information** → App Credentials → **Signing Secret** into `SLACK_SIGNING_SECRET`.
  5. **App Home** → turn on the **Home Tab**.
  6. **Event Subscriptions** → on → Request URL `<SITE_URL>/webhooks/slack/events` (it must show
     "Verified"; deploy first) → Subscribe to bot events: `app_home_opened`, `message.channels`,
     `message.groups`.
  7. **Interactivity & Shortcuts** → on → Request URL `<SITE_URL>/webhooks/slack/interactions`.
  8. **Slash Commands** → Create New Command → `/support`, Request URL
     `<SITE_URL>/webhooks/slack/commands`, usage hint `status | activity | order <number> | policies | import <url> | broadcast`.
  9. In each channel: `/invite @YourApp`. Copy each channel id (channel name → About → bottom) into
     `client/config.ts` (`slackAdminChannelId`, and `slackInbox`), and the admins' member ids into
     `slackAdmins`.

  How the client uses it:
  - **Home tab**: mode (shadow/autopilot), business hours, modules on/off, COD and cart settings,
    New broadcast, and the status of WhatsApp, email, the store and the background jobs. Only admins
    see the Change buttons; anyone else who tries is told "only admins can do this" (and it is audited).
  - **Admin channel**: each imported policy draft arrives with **Approve / Edit / Reject**. Nothing is
    answered from a policy until it is approved; editing puts it back to draft.
  - **`/support`**: `status` (today's numbers), `activity` (latest decisions), `order <number>`,
    `policies`, `import <url>`, `broadcast`. Answers are visible only to the person who asked.
  - **Inbox** (`slack_inbox`): each handed-off conversation gets one thread with the reason, the AI
    summary, the recent transcript and buttons **Take over** (pauses the assistant until Resolve),
    **Send suggestion** (review the AI's draft, then send it as yourself) and **Resolve**. Anything
    typed in the thread is sent to the customer as a staff reply; start a message with `//` for a note
    to colleagues that is not sent. If WhatsApp's 24-hour window has closed, the thread says so.
- **Email alerts** (staff and owner alerts by email, and the weekly report): a Resend account with
  the client's domain verified (Resend → Domains → add the DNS records it shows), then an API key.
  Set `RESEND_API_KEY` and `EMAIL_FROM_ADDRESS` (e.g. `support@theirshop.com`, on that domain).
  Every staff member with an `email` in `client/config.ts` then gets each handoff by email.
- **Email support** (module `email`): customers write to an address on the client's domain and get
  answers by email, with the same rules as WhatsApp; handoffs land in the Slack inbox like any other,
  and a staff reply in the thread is emailed back in the customer's email thread.
  1. **Receiving (Postmark):** create a Postmark server → its **Inbound** stream. Pick an inbound
     subdomain the client owns, e.g. `help.theirshop.com`: add the MX record Postmark shows
     (`inbound.postmarkapp.com`) and set it as the server's inbound domain. Set the inbound webhook
     after deploy (see "Webhooks" below). Env: `EMAIL_INBOUND_DOMAIN=help.theirshop.com`,
     `EMAIL_INBOUND_LOCAL_PART=support` (so the address is `support@help.theirshop.com`), and
     `POSTMARK_INBOUND_WEBHOOK_TOKEN` = a long random string (it is part of the webhook URL).
  2. **The public address:** if the client already advertises `support@theirshop.com`, have their
     mail provider forward it to `support@help.theirshop.com` (or publish that address directly).
     Replies always ask the customer to answer to the inbound address, so the thread comes back here.
  3. **Sending:** Resend with the client's domain verified (`RESEND_API_KEY`), or Postmark
     (`POSTMARK_SERVER_TOKEN`). `EMAIL_FROM_ADDRESS` on that domain (e.g. `support@theirshop.com`),
     optional `EMAIL_FROM_NAME` (defaults to the business name).
  4. Test: send an email from a personal mailbox. In shadow mode the draft appears for staff; check a
     staff reply from the Slack thread arrives in the same email conversation.

  Automatic mail (out-of-office, bounces, newsletters, mail from our own addresses) is ignored, so two
  systems never answer each other in a loop.
- **Store (Shopify)**: read-only access, scope **read_orders** only (no write scopes). Either way works:
  - **Dev Dashboard app** (what new stores get): at dev.shopify.com, in the organization that owns the
    store, create an app, give its version the **read_orders** scope, release it and install it on the
    store. Set `SHOPIFY_SHOP_DOMAIN` (`theirshop.myshopify.com`), `SHOPIFY_CLIENT_ID` and
    `SHOPIFY_CLIENT_SECRET`. The assistant swaps them for a token that lasts 24 hours and renews it
    itself. Shopify only allows this when the app and the store are in the same organization; setup
    says so plainly if not.
  - **Admin API access token** (older custom apps made in the store admin): set `SHOPIFY_SHOP_DOMAIN`
    and `SHOPIFY_ACCESS_TOKEN` (`shpat_…`).

  `npm run setup` reads one recent order to prove the connection.
- **Store (WooCommerce, COD only)**: a REST key with **Read** permission (`WOOCOMMERCE_SITE_URL`,
  `WOOCOMMERCE_CONSUMER_KEY`, `WOOCOMMERCE_CONSUMER_SECRET`).
- **HubSpot** (module `crm_sync`): in the client's HubSpot, Settings → Integrations → **Private apps**
  → create one with scopes `crm.objects.contacts.read` and `crm.objects.contacts.write`; copy its
  token into `HUBSPOT_ACCESS_TOKEN`. For tags, create a contact property of type *multiple
  checkboxes* (internal name `support_tags`, or set `crm.tagProperty`) with the tag values, and list
  the rules in `client/config.ts`, e.g.
  `crm: { tags: [{ tag: "escalated", decision: "escalate" }, { tag: "new_customer", newContact: true }] }`.
  Each audited decision becomes a note on the contact (found by phone or email, never duplicated):
  channel, topic, outcome, reason, AI summary and the Slack thread link. The conversation text is
  **not** sent unless `crm.sendTranscript: true`. Syncing runs in its own background task, so HubSpot
  being slow or down never delays a reply; a refused token or missing scope raises an owner alert, and
  the Home tab shows the last sync and the last error.

## 4. Fill in `.env`

Copy `.env.example` to `.env` and fill it in. Handoff alerts always go to Slack (the inbox thread, or
the admin channel), and also to the staff WhatsApp numbers and staff emails that are set up.
Owner alerts (the system itself is broken: AI key
missing, replies failing, a job stopped) go to the staff in `client/config.ts` by default. If you
maintain the deployment for the client and want them yourself instead, set `OPERATOR_ALERT_WHATSAPP`
and/or `OPERATOR_ALERT_EMAIL`. Setup fails if owner alerts could reach nobody. Then run:

```bash
npm install
npm run setup -- --check
```

`--check` lists every missing or wrong value for this client's configuration and changes nothing.
Fix it until it shows no ✗.

## 5. Run setup

```bash
npm run setup
```

This applies the database migrations, checks the store connection, and checks the WhatsApp IDs and
token against Meta: it says plainly if `WHATSAPP_WABA_ID` holds the app or portfolio ID, if the
token is temporary or about to expire, if the token's system user lacks the account, or if the phone
number is on a different account. It then subscribes the Meta app to the account's webhooks and
submits the templates this client needs that are not on the account yet (the staff alert, the owner
alert, and the COD confirmation if `cod` is on). It is safe to run again; run it again later to see
whether Meta has approved the templates. It ends by printing the addresses for step 7.

The Trigger.dev and Deployment sections fail until step 6 is done; that is expected the first time.

## 6. Deploy

Always migrate before deploying code: `npm run setup` (step 5) applies the migrations, and new code
may write columns an older database does not have. For later updates, run `npm run db:migrate`
against the client's database first, then deploy.

1. **Vercel**: add every `.env` value under Project → Settings → Environment Variables, then
   deploy. Vercel serves `src/server.ts`. Put the deployment's URL in `SITE_URL` (in Vercel and in
   `.env`).
2. **Trigger.dev**: add the same values under the project's Environment Variables (Production).
   Trigger.dev does **not** read Vercel's values: the replies, alerts and syncs run here, so a
   value missing here (most often `ANTHROPIC_API_KEY` or a rotated `WHATSAPP_ACCESS_TOKEN`) means
   messages arrive but nothing answers while the site looks fine. Then deploy the jobs:

   ```bash
   npx trigger.dev@4.9.1 login
   npx trigger.dev@4.9.1 deploy
   ```

   This creates the schedules declared in `src/jobs/tasks.ts`: the sweep every 10 minutes, COD sync
   every 10, cart sync every 15, owner alerts every 15, and the weekly report on Mondays.
3. Run `npm run setup -- --check` again. It now also confirms that Trigger.dev holds every value the
   jobs need (and the same visible ones as `.env`), and that the deployed site answers `/health`
   and holds the same verify token and app secret as `.env`. Fix every ✗ before step 7. Whenever
   you rotate a secret, change it in all three places (`.env`, Vercel, Trigger.dev) and re-run this.

## 7. Point the webhooks at it

Use the addresses `npm run setup` printed:

- **Meta**: under the app's WhatsApp → Configuration, set the callback URL to
  `<SITE_URL>/webhooks/whatsapp`, enter the verify token, and subscribe to `messages`. With
  `handoff: coexistence`, also subscribe to `smb_message_echoes`.
- **Slack**: the events, interactivity and `/support` command URLs (step 3, Slack app).
- **Postmark**: set the inbound webhook to `<SITE_URL>/webhooks/email/<POSTMARK_INBOUND_WEBHOOK_TOKEN>`.
  The token is part of the URL because Postmark does not sign inbound webhooks.
- **Uptime monitor** (UptimeRobot, Better Stack or similar): poll `<SITE_URL>/health` every 5
  minutes and email you when it is not 200. It reports two things: the database is reachable, and
  background jobs are still running. Owner alerts are themselves a job, so they cannot tell you the
  jobs have stopped. This monitor can.

## 8. Load the policies

```bash
npm run kb:import url https://the-client-shop.example
npm run kb:import pdf ./returns-policy.pdf
```

This creates **draft** articles and posts each one to the Slack admin channel, where an admin reads it
and presses **Approve** (or **Edit** / **Reject**). Admins can also start an import from Slack with
`/support import <url>`. The AI only ever answers from approved articles; with none approved, every
question goes to a person.

Broadcast contacts (people who agreed to receive messages) are imported from a file:
`npm run contacts:import ./customers.csv` (one per line: `phone,name`). Anyone who sent STOP is skipped.

## 9. Try it in shadow mode

New deployments start in **shadow mode**: the AI writes a draft, and staff get an alert and send
the reply themselves. Before you send anything real:

```bash
npm run test-chat     # talk to the pipeline in the terminal
```

Then send a WhatsApp message and an email to the client's real number and address. Check that the
staff alert arrives in Slack, and that `/support activity` shows the decision.

To try WhatsApp before the client's number is ready, use Meta's free test number (the app's
WhatsApp → API Setup): put its phone number ID and *its* WhatsApp Business Account ID in `.env`,
Vercel and Trigger.dev, and add your own number to its "To" list. It can only message numbers on
that list. Switch back to the client's IDs, and delete any made-up test policies, before handover.

## 10. Switch on modules and hand over

Show the client's admins the Slack app:

- **Home tab**: mode (shadow, autopilot), business hours, and which features are on. Switching
  COD or cart reminders on only acts on orders and checkouts from that moment. COD timing and the
  payment-method names their store uses; the cart reminder template. A customer's "Cancel order"
  always comes to staff; nothing is ever cancelled automatically.
- **New broadcast** (Home tab or `/support broadcast`): an approved marketing template to the
  opted-in contacts, with the recipient count and a second confirm before anything is sent.
- **`/support status`**, **`/support activity`**, **`/support order <number>`**: today's numbers,
  what the assistant decided recently, and a synced order with its COD status.

Switch to **autopilot** only once the drafts in shadow mode look right.

## What tells you something is wrong

- **Owner alerts** (to the Slack admin channel, plus `OPERATOR_ALERT_WHATSAPP` / `OPERATOR_ALERT_EMAIL` if
  set, otherwise the client's staff): repeated AI
  failures, replies that could not be delivered, staff alerts that reached nobody, a scheduled job
  reporting a problem (refused Shopify token, template not approved), or unusually high AI usage.
  Each condition is sent at most once a day.
- **Staff alerts for failed replies**: when WhatsApp reports a reply undelivered, or a send is
  refused or given up, the conversation goes to a person and staff are alerted once.
- **Message floods**: a chat sending more than 10 messages a minute (or 30 in ten minutes) is an
  auto-responder or another bot. The assistant stops answering it, runs no model, and alerts staff
  once per half hour for that chat.
- **The uptime monitor**: the site or database is down, background jobs have stopped, or customer
  messages are failing to be handled (`processing: failing` in the `/health` response).
- **The Slack Home tab and `/support status`**: the store status and any problem the COD or cart
  sync hit, and whether background jobs and replies are healthy.

## Handover

**The client creates every account** (GitHub, Vercel, Trigger.dev, Supabase/Neon, Anthropic, Meta,
Slack, Resend, HubSpot) in their own name and with their own billing, and **invites Sam**. Sam never
creates accounts for the client and transfers them later.

At handover, the client chooses one of:

- **(a) Full handover.** Sam's access is removed everywhere (checklist below). The client, or another
  developer they choose, runs upgrades from `UPGRADING.md`.
- **(b) Maintenance retainer.** Sam stays a collaborator and keeps the deployment upgraded and
  healthy. The client can remove Sam at any time with the same checklist; nothing stops working when
  they do, because every account and secret is theirs.

### Removing Sam's access (checklist)

- [ ] GitHub: remove Sam from the organisation/repo (Settings → Collaborators / People).
- [ ] Vercel: remove Sam from the team.
- [ ] Trigger.dev: remove Sam from the organisation.
- [ ] Supabase/Neon: remove Sam from the project; **reset the database password** and update
      `DATABASE_URL` in Vercel and Trigger.dev.
- [ ] Anthropic: remove Sam from the organisation; **rotate the API key**.
- [ ] Meta Business: remove Sam from the business portfolio; **generate a new system-user token**.
- [ ] Slack: remove Sam from the workspace; **rotate the bot token and signing secret** if Sam had them.
- [ ] Resend / HubSpot / Google Cloud: remove Sam; rotate any keys Sam had.
- [ ] Update every rotated value in `.env` (client's copy), Vercel and Trigger.dev, redeploy both, and
      run `npm run setup -- --check` until it shows no ✗.
