# Upgrading a client repo to a new engine release

A client repo is an engine release plus `client/`, `.env*`, `.engine-version` and `README.md`.
Because nothing else is ever edited there (`npm run check:boundary` enforces it), an upgrade is a
clean `git merge` of the new tag.

## Steps

```bash
# 1. Get the new release
git fetch upstream --tags
git checkout -b upgrade/v1.1.0 main

# 2. Merge the tag (must merge cleanly; a conflict outside client/ means the rule was broken)
git merge --no-ff v1.1.0 -m "Upgrade engine to v1.1.0"

# 3. Record the version
echo v1.1.0 > .engine-version
git commit -am "Engine v1.1.0"

# 4. Read the release notes below: add new env vars (in .env, Vercel AND Trigger.dev), review settings
npm ci
npm run check:boundary
npm run typecheck && npm test

# 5. Migrate the client's database BEFORE the new code runs in production
npm run db:migrate

# 6. Re-run setup (submits new WhatsApp templates, checks everything)
npm run setup

# 7. Open a PR, check the Vercel preview deployment answers /health, then merge
git push -u origin upgrade/v1.1.0
gh pr create --fill
# after merge: deploy the jobs
npx trigger.dev@<version in package.json> deploy
```

If `git merge` conflicts in `client/`, keep the client's values and add any new fields from the
engine's version. A conflict anywhere else means someone edited engine code in the client repo: move
that change into the engine instead, and take the engine's version of the file.

## Release notes for upgraders

### v1.2.0

- No migrations. New optional env vars `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET` (only for a Shopify
  Dev Dashboard app; an existing `SHOPIFY_ACCESS_TOKEN` keeps working and wins if both are set).
  Merge the tag, bump `.engine-version`, redeploy Vercel and Trigger.dev.

### v1.1.1

- No migrations, env vars, config fields or Slack scopes. Merge the tag, bump `.engine-version`,
  redeploy Vercel and Trigger.dev.

### v1.1.0

- **New env vars:** see `docs/REVIEW.md` → "Env vars and config fields" for the full list with defaults
  (Slack app: `SLACK_BOT_TOKEN`, `SLACK_SIGNING_SECRET`; CRM: `HUBSPOT_ACCESS_TOKEN`; clinic calendar:
  Google service-account variables). Removed: `ADMIN_PASSWORD_HASH`, `SESSION_SECRET`, `SLACK_WEBHOOK_URL`.
- **New migrations:** 0006 onward (listed in `docs/REVIEW.md`). Run `npm run db:migrate` before deploying.
- **New config fields** in `client/config.ts`: `industry` (default `"ecommerce"`), Slack channel IDs and
  admins, `slackInbox`, `crm`, `clinic` (clinic pack only). Existing configs keep working; setup tells you
  what is missing.
- **New templates to submit:** appointment reminders (clinic pack with `appointment_reminders` only);
  `npm run setup` submits them.
- **Migration 0009** adds `messages.buttons`, `appointments` and `appointment_actions`. Harmless for e-commerce
  clients (the tables stay empty).
- **Clinic clients only:** `industry: "clinic"` and the `clinic` block (emergency number, doctors and their
  hours/calendars, slot length, notice, booking window), `GOOGLE_SERVICE_ACCOUNT_EMAIL` and
  `GOOGLE_SERVICE_ACCOUNT_KEY`, calendars shared with the service account (`npm run setup` checks each one).
- **Settings to review:** the settings website is gone; the client manages everything from Slack (App Home).
  Make sure `slackAdmins` lists the people who may change settings.

### v1.0.0

First release; nothing to upgrade from.
