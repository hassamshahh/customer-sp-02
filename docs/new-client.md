# Setting up a new client

One deployment serves one business, on that business's own accounts. Do these steps in order.
Allow about two hours, plus up to a day for Meta to review the WhatsApp templates.

## 1. Copy the repo

Make a new private repository from this one, named after the client. Nothing is shared between
clients: each copy has its own database, accounts and secrets.

## 2. Fill in `client/config.ts`

| Field | What to put |
| --- | --- |
| `businessName` | As customers know it. Used in staff alerts, the COD message, the weekly report. |
| `languages` | The languages customers write in (`en`, `ur`, `roman_ur`, `ar`). |
| `timezone` | IANA name, e.g. `Asia/Karachi`. The weekly report goes out Monday 09:00 here. |
| `phoneCountryCode` | Digits only, e.g. `92`. Turns local store numbers (`0300 …`) into WhatsApp numbers. |
| `staff` | Who gets handoff alerts: a name, and a WhatsApp number and/or an email address. |
| `handoff` | `alert` (staff reply from anywhere) or `coexistence` (staff reply in the WhatsApp Business app, and their reply pauses the bot on that chat for 3 hours). |
| `modules` | The features this client has: `orders`, `email`, `cod`, `broadcasts`, `carts`, `welcome_menu`, `weekly_report`. The client switches each one on or off on the settings page. |

## 3. Create the client's accounts

Create each on the client's own account (or one you transfer to them at handover):

- **Postgres**: Supabase or Neon. Copy the pooled connection string, with `sslmode=require`.
- **Anthropic**: an API key. Set a monthly spend limit.
- **Trigger.dev**: a project. Copy the project ref (`proj_…`) and the production secret key (`tr_prod_…`).
- **Vercel**: a project for the web app. Import the new repository.
- **WhatsApp** (if any module or staff alert uses it): a Meta app with the WhatsApp product, the
  client's number on it, and a permanent system-user access token with `whatsapp_business_messaging`
  and `whatsapp_business_management`. You need the phone number ID, the WhatsApp Business Account
  ID, the app secret, and a verify token (any random string you choose).
- **Email** (if the `email` module is used): Postmark inbound on a domain or subdomain the client
  owns, and Resend (or Postmark) for sending, with that domain verified.
- **Store**: for Shopify, a custom app with **read_orders** only (no write scopes). For
  WooCommerce (COD only), a REST key with **Read** permission.

## 4. Fill in `.env`

Copy `.env.example` to `.env` and fill it in. Then run:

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

This applies the database migrations, checks the store connection, subscribes the Meta app to the
WhatsApp account's webhooks, and submits the WhatsApp templates this client needs (the staff alert,
and the COD confirmation if `cod` is on). It is safe to run again; run it again later to see whether
Meta has approved the templates. It ends by printing the addresses for step 7.

## 6. Deploy

1. **Vercel**: add every `.env` value under Project → Settings → Environment Variables, then
   deploy. Vercel serves `src/server.ts`. Put the deployment's URL in `SITE_URL` (in Vercel and in
   `.env`).
2. **Trigger.dev**: add the same values under the project's Environment Variables (Production),
   then deploy the jobs:

   ```bash
   npx trigger.dev@4.9.1 login
   npx trigger.dev@4.9.1 deploy
   ```

   This creates the schedules declared in `src/jobs/tasks.ts`: the sweep every 10 minutes, COD sync
   every 10, cart sync every 15, owner alerts every 15, and the weekly report on Mondays.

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

- **Owner alerts** (`OPERATOR_ALERT_EMAIL`): repeated AI failures, replies that could not be
  delivered, a scheduled job reporting a problem (refused Shopify token, template not approved), or
  unusually high AI usage. Each condition is emailed at most once a day.
- **The uptime monitor**: the site or database is down, or background jobs have stopped.
- **The Orders page**: the last COD and cart sync, and any problem they hit.

## Moving the deployment to the client

Each service is on the client's account, so handing over means transferring ownership in each
dashboard and giving the client the settings page password. Then rotate the WhatsApp access token
and the session secret, update the values in Vercel and Trigger.dev, and redeploy.
