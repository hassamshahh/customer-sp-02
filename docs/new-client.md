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
   git clone --branch v1.1.0 git@github.com:<engine-owner>/customer-sp-02.git theirshop-support
   cd theirshop-support
   git checkout -b main
   git remote rename origin upstream                      # the engine, for upgrades
   git remote add origin git@github.com:<client-org>/theirshop-support.git
   cat .engine-version                                     # must say the tag you cloned, e.g. v1.1.0
   git push -u origin main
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
| `staff` | Who gets handoff alerts: a name, and a WhatsApp number and/or an email address. With a Slack channel (below) this can be just names and emails. |
| `handoff` | `alert` (staff reply from anywhere) or `coexistence` (staff reply in the WhatsApp Business app, and their reply pauses the bot on that chat for 3 hours). |
| `modules` | The features this client has: `orders`, `email`, `cod`, `broadcasts`, `carts`, `welcome_menu`, `weekly_report`. The client switches each one on or off on the settings page. |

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
- **Slack app** (the team's inbox; module `slack_inbox`). In the client's Slack workspace:
  1. Create **private** channels limited to staff, e.g. `#support-inbox` (handoffs) and, if you want
     every conversation visible, `#support-feed`. **Customer messages are shown in these channels**,
     so keep them private and staff-only. A **clinic** must first confirm that patient messages in
     Slack are acceptable for them (their privacy obligations); if not, don't enable `slack_inbox`.
  2. api.slack.com/apps → **Create New App** → From scratch → the client's workspace.
  3. **OAuth & Permissions** → Bot Token Scopes: `chat:write`, `channels:history`, `groups:history`,
     `users:read` (and `commands` for the control panel). **Install to Workspace**, then copy the
     **Bot User OAuth Token** (`xoxb-…`) into `SLACK_BOT_TOKEN`.
  4. **Basic Information** → App Credentials → **Signing Secret** into `SLACK_SIGNING_SECRET`.
  5. **Event Subscriptions** → on → Request URL `<SITE_URL>/webhooks/slack/events` (it must show
     "Verified"; deploy first) → Subscribe to bot events: `message.channels`, `message.groups`,
     `app_home_opened`.
  6. **Interactivity & Shortcuts** → on → Request URL `<SITE_URL>/webhooks/slack/interactions`.
  7. In each channel: `/invite @YourApp`. Copy the channel id (channel name → About → bottom) into
     `client/config.ts`: `slackInbox: { channelId: "C…", mirrorAll: false }` (with `mirrorAll: true`,
     also `feedChannelId`). Add `"slack_inbox"` to `modules`, and switch it on.

  How the team uses it: each handed-off conversation gets one thread with the reason, the AI summary,
  the recent transcript and buttons **Take over** (pauses the assistant until Resolve), **Send
  suggestion** (review the AI's draft, then send it as yourself) and **Resolve**. Anything typed in the
  thread is sent to the customer as a staff reply; start a message with `//` for a note to colleagues
  that is not sent. Customer messages keep arriving in the thread. If WhatsApp's 24-hour window has
  closed, the thread says so instead of failing silently.
- **Slack alerts without the app** (simpler, one-way): api.slack.com/apps → **Incoming Webhooks** →
  **Add New Webhook to Workspace** → pick the channel; copy the URL into `SLACK_WEBHOOK_URL`. Handoffs
  are posted with the reason, the AI summary and a link; owner alerts too.
- **Email alerts** (staff and owner alerts by email, and the weekly report): a Resend account with
  the client's domain verified (Resend → Domains → add the DNS records it shows), then an API key.
  Set `RESEND_API_KEY` and `EMAIL_FROM_ADDRESS` (e.g. `support@theirshop.com`, on that domain).
  Every staff member with an `email` in `client/config.ts` then gets each handoff by email.
- **Email** (if the `email` module is used): Postmark inbound on a domain or subdomain the client
  owns, and Resend (or Postmark) for sending, with that domain verified.
- **Store**: for Shopify, a custom app with **read_orders** only (no write scopes). For
  WooCommerce (COD only), a REST key with **Read** permission.

## 4. Fill in `.env`

Copy `.env.example` to `.env` and fill it in. Handoff alerts go to the Slack channel, the staff
WhatsApp numbers and the staff emails, whichever are set up; setup fails if they could reach nobody.
Owner alerts (the system itself is broken: AI key
missing, replies failing, a job stopped) go to the staff in `client/config.ts` by default. If you
maintain the deployment for the client and want them yourself instead, set `OPERATOR_ALERT_WHATSAPP`
and/or `OPERATOR_ALERT_EMAIL`. Setup fails if owner alerts could reach nobody. Then run:

```bash
npm install
npm run -s set-password -- "a password for the client"   # paste the output into ADMIN_PASSWORD_HASH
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

This creates **draft** articles. The client reads and approves each one on the settings page
(Policies). The AI only ever answers from approved articles; with none approved, every question goes
to a person.

## 9. Try it in shadow mode

New deployments start in **shadow mode**: the AI writes a draft, and staff get an alert and send
the reply themselves. Before you send anything real:

```bash
npm run test-chat     # talk to the pipeline in the terminal
```

Then send a WhatsApp message and an email to the client's real number and address. Check that the
staff alert arrives, and that the conversation appears on the Activity page.

To try WhatsApp before the client's number is ready, use Meta's free test number (the app's
WhatsApp → API Setup): put its phone number ID and *its* WhatsApp Business Account ID in `.env`,
Vercel and Trigger.dev, and add your own number to its "To" list. It can only message numbers on
that list. Switch back to the client's IDs, and delete any made-up test policies, before handover.

## 10. Switch on modules and hand over

Show the client the settings page:

- **Settings**: mode (shadow, autopilot), business hours, and which features are on. Switching
  COD or cart reminders on only acts on orders and checkouts from that moment.
- **Orders**: COD timing and the payment-method names their store uses, cart reminder template,
  and the recent orders and carts with their status. A customer's "Cancel order" always comes to
  staff; nothing is ever cancelled automatically.
- **Broadcasts**: the opted-in audience, contact import, and sending an approved marketing template.
- **Activity**: what the assistant decided recently.

Switch to **autopilot** only once the drafts in shadow mode look right.

## What tells you something is wrong

- **Owner alerts** (to the Slack channel, plus `OPERATOR_ALERT_WHATSAPP` / `OPERATOR_ALERT_EMAIL` if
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
- **The settings page sign-in** locks an address out for 15 minutes after 10 wrong passwords.
- **The Orders page**: the last COD and cart sync, and any problem they hit.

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
